import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { RoomObject } from "../src/room-object";
import { DEFAULT_SETTINGS, emptyRoomTtl } from "../src/settings";

/** Durable Object storage 대역: 값, 알람, deleteAll 을 메모리에 둔다. */
class FakeStorage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }
  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
}

/** 서버 쪽 WebSocket 대역. 클라이언트가 보낸 척 `emit` 하고, 서버가 보낸 것은 `received` 에 쌓인다. */
class FakeSocket {
  readonly received: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();
  accept(): void {}
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(text: string): void {
    this.received.push(JSON.parse(text));
  }
  close(): void {}
  emit(type: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  /** 클라이언트가 메시지를 보냈다고 가정한다. */
  say(msg: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(msg) });
  }
  lastOf(type: string): Record<string, unknown> | undefined {
    return [...this.received].reverse().find((m) => m.type === type);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));

function makeRoomObject() {
  const storage = new FakeStorage();
  const ctx = { storage, blockConcurrencyWhile: (fn: () => Promise<void>) => fn() };
  const env = {} as Env;
  const obj = new RoomObject(ctx as unknown as DurableObjectState, env);
  // fetch() 는 WebSocketPair·status 101 응답을 쓰므로, 소켓 연결부(attach)를 직접 부른다.
  const attach = (mode: "create" | "join") => {
    const ws = new FakeSocket();
    (obj as unknown as { attach(ws: FakeSocket, mode: string): void }).attach(ws, mode);
    return ws;
  };
  // fetch() 가 URL 에서 읽는 방 코드를 대신 심는다.
  const probe = async (code: string) => obj.fetch(new Request(`https://room/probe?code=${code}`));
  return { obj, storage, attach, probe };
}

async function createRoom(h: ReturnType<typeof makeRoomObject>, nickname = "호스트") {
  await h.probe("ABC234");
  const ws = h.attach("create");
  ws.say({ type: "create_room", nickname });
  await tick();
  return ws;
}

describe("RoomObject 방 수명", () => {
  it("로비에서 혼자 있던 방장의 소켓이 끊겨도 방은 남고, 같은 코드로 다시 들어올 수 있다", async () => {
    const h = makeRoomObject();
    const host = await createRoom(h);
    expect(host.lastOf("joined")?.code).toBe("ABC234");

    host.emit("close"); // 링크를 공유하러 앱을 옮기거나 새로고침
    await tick();

    expect((await h.probe("ABC234")).status).toBe(200); // 방이 아직 있다
    expect(h.storage.alarm).not.toBeNull(); // 정리는 알람이 맡는다

    const guest = h.attach("join");
    guest.say({ type: "join_room", nickname: "게스트" });
    await tick();
    expect(guest.lastOf("error")).toBeUndefined();
    expect(guest.lastOf("joined")?.is_host).toBe(true); // 비어 있던 방이라 방장을 이어받는다
  });

  it("로비 유예는 게임 중 유예보다 길다", () => {
    expect(emptyRoomTtl(DEFAULT_SETTINGS, "lobby")).toBe(DEFAULT_SETTINGS.emptyLobbyTtlSeconds);
    expect(emptyRoomTtl(DEFAULT_SETTINGS, "playing")).toBe(DEFAULT_SETTINGS.emptyRoomTtlSeconds);
    expect(DEFAULT_SETTINGS.emptyLobbyTtlSeconds).toBeGreaterThan(DEFAULT_SETTINGS.emptyRoomTtlSeconds);
  });

  it("유예 알람이 울릴 때 아무도 없으면 방을 지운다", async () => {
    const h = makeRoomObject();
    const host = await createRoom(h);
    host.emit("close");
    await tick();

    await h.obj.alarm();

    expect((await h.probe("ABC234")).status).toBe(404);
    const late = h.attach("join");
    late.say({ type: "join_room", nickname: "늦은사람" });
    await tick();
    expect(late.lastOf("error")).toMatchObject({ message: "존재하지 않는 방 코드입니다", code: "room_not_found" });
  });

  it("알람이 울릴 때 누군가 돌아와 있으면 방을 지우지 않는다", async () => {
    const h = makeRoomObject();
    const host = await createRoom(h);
    host.emit("close");
    await tick();
    const back = h.attach("join");
    back.say({ type: "join_room", nickname: "호스트" });
    await tick();
    expect(h.storage.alarm).toBeNull(); // 돌아오면 삭제 예약이 취소된다

    await h.obj.alarm();

    expect((await h.probe("ABC234")).status).toBe(200);
  });

  it("다른 사람이 남아 있으면 유예 알람을 걸지 않는다", async () => {
    const h = makeRoomObject();
    const host = await createRoom(h);
    const friend = h.attach("join");
    friend.say({ type: "join_room", nickname: "친구" });
    await tick();

    host.emit("close");
    await tick();

    expect(h.storage.alarm).toBeNull();
    expect((await h.probe("ABC234")).status).toBe(200);
  });

  it("알 수 없는 코드로 들어오면 room_not_found 오류 코드를 받는다", async () => {
    const h = makeRoomObject();
    await h.probe("ZZZZZZ");
    const ws = h.attach("join");
    ws.say({ type: "join_room", nickname: "누군가" });
    await tick();
    expect(ws.lastOf("error")?.code).toBe("room_not_found");
  });
});
