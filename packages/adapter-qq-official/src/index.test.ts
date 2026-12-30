import type {
  Awaitable,
  BotEvents,
  IncomingMessage,
  KeyValueStore,
  Logger
} from "@umx-bot/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ListableMemoryStore } from "./fixtures/listable-memory-store.js";
import { QqOfficialAdapter } from "./index.js";
import { mapIncomingMessage } from "./mapping/incoming-message.js";

class AdapterTestLogger implements Logger {
  public debug(): void {}
  public info(): void {}
  public warn(): void {}
  public error(): void {}
  public child(): Logger {
    return this;
  }
}

class TestStore implements KeyValueStore {
  public readonly values = new Map<string, unknown>();
  public readonly writes: Array<{ key: string; value: unknown }> = [];
  public async get<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }
  public async set<T>(key: string, value: T): Promise<void> {
    this.values.set(key, value);
    this.writes.push({ key, value });
  }
  public async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }
  public async update<T>(
    key: string,
    updater: (current: T | undefined) => T | undefined
  ): Promise<T | undefined> {
    const next = updater(this.values.get(key) as T | undefined);
    if (next === undefined) {
      this.values.delete(key);
    } else {
      this.values.set(key, next);
    }
    return next;
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("QqOfficialAdapter send", () => {
  it("increments reply sequence for repeated replies", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requestBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const message = {
      scope: "group" as const,
      conversationId: "group",
      content: "reply",
      delivery: {
        type: "passive" as const,
        target: { type: "message" as const, messageId: "incoming-message" }
      }
    };
    await adapter.send(message);
    await adapter.send(message);

    expect(requestBodies.map((body) => body.msg_seq)).toEqual([1, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("refreshes credentials once after an unauthorized response", async () => {
    let tokenRequests = 0;
    let messageRequests = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("getAppAccessToken")) {
        tokenRequests += 1;
        return new Response(
          JSON.stringify({
            access_token: `token-${tokenRequests}`,
            expires_in: 7200
          }),
          { status: 200 }
        );
      }
      messageRequests += 1;
      return new Response(
        messageRequests === 1 ? "{}" : JSON.stringify({ id: "sent" }),
        {
          status: messageRequests === 1 ? 401 : 200
        }
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery: { type: "active", idempotencyKey: "unauthorized-test" },
      content: "hello"
    });

    expect(tokenRequests).toBe(2);
    expect(messageRequests).toBe(2);
  });

  it("uploads an image URL and sends a rich reply", async () => {
    const requests: Array<{
      url: string;
      body: Record<string, unknown>;
    }> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ url, body });
        return url.endsWith("/files")
          ? new Response(JSON.stringify({ file_info: "uploaded-image" }), {
              status: 200
            })
          : new Response(JSON.stringify({ id: "sent" }), { status: 200 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.send({
      scope: "group",
      conversationId: "group/id",
      delivery: {
        type: "passive",
        target: { type: "message", messageId: "incoming" }
      },
      content: {
        text: "图片说明",
        media: [
          {
            type: "image",
            source: {
              type: "url",
              url: "https://example.com/picture.png"
            }
          }
        ]
      }
    });

    expect(requests).toEqual([
      {
        url: "https://api.bot.qq.com/v2/groups/group%2Fid/files",
        body: {
          file_type: 1,
          srv_send_msg: false,
          url: "https://example.com/picture.png"
        }
      },
      {
        url: "https://api.bot.qq.com/v2/groups/group%2Fid/messages",
        body: {
          msg_type: 7,
          content: "图片说明",
          media: { file_info: "uploaded-image" },
          msg_id: "incoming",
          msg_seq: 1
        }
      }
    ]);
  });

  it("uploads binary media as base64", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requestBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>
        );
        return url.endsWith("/files")
          ? new Response(JSON.stringify({ file_info: "voice-info" }), {
              status: 200
            })
          : new Response(JSON.stringify({ id: "sent" }), { status: 200 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery: { type: "active", idempotencyKey: "audio-test" },
      content: {
        media: [
          {
            type: "audio",
            filename: "hello.wav",
            source: {
              type: "data",
              data: new Uint8Array([1, 2, 3])
            }
          }
        ]
      }
    });

    expect(requestBodies).toEqual([
      {
        file_type: 3,
        srv_send_msg: false,
        file_name: "hello.wav",
        file_data: "AQID"
      },
      {
        msg_type: 7,
        content: "",
        media: { file_info: "voice-info" }
      }
    ]);
  });

  it("sends text separately before non-image media", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requestBodies.push(
          JSON.parse(String(init?.body)) as Record<string, unknown>
        );
        return url.endsWith("/files")
          ? new Response(JSON.stringify({ file_info: "video-info" }), {
              status: 200
            })
          : new Response(JSON.stringify({ id: "sent" }), { status: 200 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.send({
      scope: "group",
      conversationId: "group",
      delivery: {
        type: "passive",
        target: { type: "message", messageId: "incoming" }
      },
      content: {
        text: "演示视频",
        media: [
          {
            type: "video",
            source: { type: "url", url: "https://example.com/demo.mp4" }
          }
        ]
      }
    });

    expect(requestBodies).toEqual([
      {
        msg_type: 0,
        content: "演示视频",
        msg_id: "incoming",
        msg_seq: 1
      },
      {
        file_type: 2,
        srv_send_msg: false,
        url: "https://example.com/demo.mp4"
      },
      {
        msg_type: 7,
        content: "",
        media: { file_info: "video-info" },
        msg_id: "incoming",
        msg_seq: 2
      }
    ]);
  });

  it("sends markdown navigation with command buttons", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requestBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.send({
      scope: "group",
      conversationId: "group",
      delivery: {
        type: "passive",
        target: { type: "message", messageId: "incoming" }
      },
      content: {
        markdown: "# 导航\n请选择操作",
        keyboard: {
          rows: [
            [
              {
                id: "ping",
                label: "在线状态",
                action: "command",
                data: "/ping",
                style: "primary"
              }
            ]
          ]
        }
      }
    });

    expect(requestBodies).toEqual([
      {
        msg_type: 2,
        markdown: { content: "# 导航\n请选择操作" },
        keyboard: {
          content: {
            rows: [
              {
                buttons: [
                  {
                    id: "ping",
                    render_data: {
                      label: "在线状态",
                      visited_label: "在线状态",
                      style: 1
                    },
                    action: {
                      type: 2,
                      permission: { type: 2 },
                      data: "/ping",
                      enter: true,
                      reply: false,
                      unsupport_tips: "请手动发送 /ping"
                    }
                  }
                ]
              }
            ]
          }
        },
        msg_id: "incoming",
        msg_seq: 1
      }
    ]);
  });

  it("serializes link/callback actions and template keyboards", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const delivery = {
      type: "passive" as const,
      target: { type: "message" as const, messageId: "incoming" }
    };

    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery,
      content: {
        markdown: "actions",
        keyboard: {
          rows: [
            [
              {
                label: "打开",
                action: "link",
                url: "https://example.com",
                style: "success"
              },
              {
                label: "回调",
                action: "callback",
                data: "callback-data",
                style: "danger",
                visibleTo: { minimumRole: "admin" }
              }
            ]
          ]
        }
      }
    });
    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery,
      content: {
        markdown: "template",
        keyboard: {
          platform: "qq-official",
          kind: "keyboard-template",
          id: "keyboard-template"
        }
      }
    });

    expect(bodies[0]).toMatchObject({
      keyboard: {
        content: {
          rows: [
            {
              buttons: [
                {
                  render_data: { style: 2 },
                  action: {
                    type: 0,
                    data: "https://example.com"
                  }
                },
                {
                  render_data: { style: 3 },
                  action: {
                    type: 1,
                    data: "callback-data",
                    permission: { type: 1 }
                  }
                }
              ]
            }
          ]
        }
      }
    });
    expect(bodies[1]).toMatchObject({
      keyboard: { id: "keyboard-template" }
    });
  });

  it("falls back to markdown when custom buttons are unavailable", async () => {
    const requestBodies: Array<Record<string, unknown>> = [];
    let messageRequests = 0;
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requestBodies.push(JSON.parse(String(init?.body)));
        messageRequests += 1;
        return new Response(
          messageRequests === 1
            ? "keyboard permission denied"
            : JSON.stringify({ id: "sent" }),
          { status: messageRequests === 1 ? 400 : 200 }
        );
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery: {
        type: "passive",
        target: { type: "message", messageId: "incoming" }
      },
      content: {
        markdown: "# 导航",
        keyboard: {
          rows: [[{ label: "帮助", action: "command", data: "/help" }]]
        }
      }
    });

    expect(requestBodies).toHaveLength(2);
    expect(requestBodies[0]).toHaveProperty("keyboard");
    expect(requestBodies[1]).not.toHaveProperty("keyboard");
    expect(requestBodies[1]).toMatchObject({
      msg_type: 2,
      markdown: { content: "# 导航" },
      msg_id: "incoming",
      msg_seq: 2
    });
  });

  it("rejects unsafe media protocols before making requests", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await expect(
      adapter.send({
        scope: "group",
        conversationId: "group",
        delivery: { type: "active", idempotencyKey: "unsafe-media-test" },
        content: {
          media: [
            {
              type: "image",
              source: { type: "url", url: "file:///etc/passwd" }
            }
          ]
        }
      })
    ).rejects.toThrow("must use HTTP or HTTPS");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns receipts and reuses the outbox result for active messages", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("getAppAccessToken")) {
        return new Response(
          JSON.stringify({ access_token: "token", expires_in: 7200 }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          id: "qq-message-1",
          timestamp: "2026-07-29T00:00:00.000Z",
          ext_info: { audit: "ok" }
        }),
        { status: 200 }
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const outgoing = {
      scope: "direct" as const,
      conversationId: "user",
      delivery: {
        type: "active" as const,
        idempotencyKey: "notification-1"
      },
      content: "hello"
    };

    const first = await adapter.send(outgoing);
    const second = await adapter.send(outgoing);

    expect(first).toMatchObject({
      platform: "qq-official",
      scope: "direct",
      conversationId: "user",
      id: "qq-message-1"
    });
    expect(first.timestamp.toISOString()).toBe("2026-07-29T00:00:00.000Z");
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(adapter.getOutboxStatus("notification-1")).resolves.toBe(
      "sent"
    );
  });

  it("keeps uncertain active sends pending and refuses blind resends", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes("getAppAccessToken")) {
        return new Response(
          JSON.stringify({ access_token: "token", expires_in: 7200 }),
          { status: 200 }
        );
      }
      throw new TypeError("connection reset after request");
    });
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const outgoing = {
      scope: "direct" as const,
      conversationId: "user",
      delivery: {
        type: "active" as const,
        idempotencyKey: "uncertain-1"
      },
      content: "hello"
    };

    await expect(adapter.send(outgoing)).rejects.toMatchObject({
      httpStatus: 0,
      retryable: true
    });
    await expect(adapter.send(outgoing)).rejects.toThrow(
      "refusing an automatic resend"
    );
    await expect(adapter.getOutboxStatus("uncertain-1")).resolves.toBe(
      "uncertain"
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retains an uncertain outbox record when sent receipt persistence fails", async () => {
    class FailingSentStore extends TestStore {
      public override async set<T>(key: string, value: T): Promise<void> {
        if (
          key.includes(":outbox:") &&
          (value as { status?: string }).status === "sent"
        ) {
          throw new Error("injected SQLite write failure");
        }
        await super.set(key, value);
      }
    }
    const store = new FailingSentStore();
    const fetchMock = vi.fn(async (input: string | URL | Request) =>
      String(input).includes("getAppAccessToken")
        ? new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          )
        : new Response(JSON.stringify({ id: "qq-message-1" }), {
            status: 200
          })
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    const outgoing = {
      scope: "direct" as const,
      conversationId: "user",
      delivery: {
        type: "active" as const,
        idempotencyKey: "sent-store-failure"
      },
      content: "hello"
    };

    await expect(adapter.send(outgoing)).rejects.toThrow(
      "injected SQLite write failure"
    );
    await expect(adapter.getOutboxStatus("sent-store-failure")).resolves.toBe(
      "uncertain"
    );
    await expect(adapter.send(outgoing)).rejects.toThrow(
      "refusing an automatic resend"
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retains uncertain outbox state after a multi-message partial success", async () => {
    let messageRequests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        if (url.endsWith("/files")) {
          return new Response(JSON.stringify({ file_info: "audio-file" }), {
            status: 200
          });
        }
        messageRequests += 1;
        return messageRequests === 1
          ? new Response(JSON.stringify({ id: "text-sent" }), { status: 200 })
          : new Response(
              JSON.stringify({ err_code: 400, message: "media rejected" }),
              { status: 400 }
            );
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const outgoing = {
      scope: "direct" as const,
      conversationId: "user",
      delivery: {
        type: "active" as const,
        idempotencyKey: "partial-rich"
      },
      content: {
        text: "first",
        media: [
          {
            type: "audio" as const,
            source: { type: "url" as const, url: "https://example.com/a.silk" }
          }
        ] as const
      }
    };

    await expect(adapter.send(outgoing)).rejects.toMatchObject({
      httpStatus: 400
    });
    await expect(adapter.getOutboxStatus("partial-rich")).resolves.toBe(
      "uncertain"
    );
    await expect(adapter.send(outgoing)).rejects.toThrow(
      "refusing an automatic resend"
    );
    expect(messageRequests).toBe(2);
  });

  it("serializes event replies, references and wakeup delivery distinctly", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: `sent-${bodies.length}` }), {
          status: 200
        });
      }
    );
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    await (
      adapter as unknown as {
        quota: { noteInteraction(id: string, at: Date): Promise<void> };
      }
    ).quota.noteInteraction("user", new Date());

    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery: {
        type: "passive",
        target: { type: "event", eventId: "event-1" }
      },
      reference: {
        messageId: "quoted-message",
        ignoreGetMessageError: true
      },
      content: "event reply"
    });
    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery: {
        type: "platform",
        platform: "qq-official",
        mode: "wakeup",
        idempotencyKey: "wakeup-1"
      },
      content: "come back"
    });

    expect(bodies).toEqual([
      {
        msg_type: 0,
        content: "event reply",
        message_reference: {
          message_id: "quoted-message",
          ignore_get_message_error: true
        },
        event_id: "event-1"
      },
      {
        msg_type: 0,
        content: "come back",
        is_wakeup: true
      }
    ]);
  });

  it("routes recall and typing requests without exposing credentials", async () => {
    const requests: Array<{
      url: string;
      method: string | undefined;
      body: unknown;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requests.push({
          url: String(input),
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined
        });
        return init?.method === "DELETE"
          ? new Response(undefined, { status: 204 })
          : new Response(JSON.stringify({ id: "typing" }), { status: 200 });
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    await adapter.recall({
      platform: "qq-official",
      scope: "group",
      conversationId: "group/id",
      id: "message/id",
      timestamp: new Date()
    });
    await adapter.setTyping(
      {
        platform: "qq-official",
        scope: "direct",
        conversationId: "user"
      },
      30,
      { type: "message", messageId: "incoming" }
    );

    expect(requests).toEqual([
      {
        url: "https://api.bot.qq.com/v2/groups/group%2Fid/messages/message%2Fid",
        method: "DELETE",
        body: undefined
      },
      {
        url: "https://api.bot.qq.com/v2/users/user/messages",
        method: "POST",
        body: {
          msg_type: 6,
          input_notify: {
            input_type: 1,
            input_second: 30
          },
          msg_id: "incoming",
          msg_seq: 1
        }
      }
    ]);
  });

  it("manages append, replace and completion for direct-message streams", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            id: "stream-1",
            timestamp: "2026-07-29T00:00:00.000Z"
          }),
          { status: 200 }
        );
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });

    const stream = await adapter.openMessageStream({
      conversation: {
        platform: "qq-official",
        scope: "direct",
        conversationId: "user"
      },
      delivery: {
        type: "passive",
        target: { type: "message", messageId: "incoming" }
      },
      contentType: "markdown",
      initialContent: "A",
      inputMode: "replace"
    });
    await stream.append(" B");
    await stream.replace("A B C");
    await stream.complete();

    expect(stream.id).toBe("stream-1");
    expect(stream.index).toBe(4);
    expect(stream.state).toBe("completed");
    expect(bodies).toEqual([
      {
        input_mode: "replace",
        input_state: 1,
        index: 0,
        content_type: "markdown",
        content_raw: "A",
        msg_id: "incoming",
        msg_seq: 1
      },
      {
        input_mode: "append",
        input_state: 1,
        index: 1,
        content_type: "markdown",
        content_raw: " B",
        stream_msg_id: "stream-1",
        msg_id: "incoming",
        msg_seq: 1
      },
      {
        input_mode: "replace",
        input_state: 1,
        index: 2,
        content_type: "markdown",
        content_raw: "A B C",
        stream_msg_id: "stream-1",
        msg_id: "incoming",
        msg_seq: 1
      },
      {
        input_mode: "replace",
        input_state: 10,
        index: 3,
        content_type: "markdown",
        content_raw: "A B C",
        stream_msg_id: "stream-1",
        msg_id: "incoming",
        msg_seq: 1
      }
    ]);
  });

  it("marks a stream uncertain after a rejected chunk and requires recovery", async () => {
    let chunks = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        chunks += 1;
        return chunks === 1
          ? new Response(JSON.stringify({ id: "stream-1" }), { status: 200 })
          : new Response(
              JSON.stringify({
                err_code: 40007,
                message: "已下发内容前缀不可修改"
              }),
              { status: 400 }
            );
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const stream = await adapter.openMessageStream({
      conversation: {
        platform: "qq-official",
        scope: "direct",
        conversationId: "user"
      },
      delivery: {
        type: "passive",
        target: { type: "event", eventId: "event-1" }
      },
      contentType: "text",
      initialContent: "prefix"
    });

    await expect(stream.replace("changed")).rejects.toMatchObject({
      errCode: 40007
    });
    expect(stream.state).toBe("uncertain");
    await expect(stream.complete("fallback")).rejects.toThrow(
      "message stream is uncertain"
    );
    await expect(stream.retry()).rejects.toMatchObject({ errCode: 40007 });
    expect(chunks).toBe(3);
  });

  it("persists active stream progress and explicitly retries an uncertain chunk", async () => {
    const store = new TestStore();
    const bodies: Array<Record<string, unknown>> = [];
    let chunks = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        chunks += 1;
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        if (chunks === 2) {
          throw new TypeError("connection reset after stream chunk");
        }
        return new Response(JSON.stringify({ id: "stream-1" }), {
          status: 200
        });
      })
    );
    const options = {
      conversation: {
        platform: "qq-official",
        scope: "direct" as const,
        conversationId: "user"
      },
      delivery: {
        type: "active" as const,
        idempotencyKey: "stream-job-1"
      },
      contentType: "text" as const,
      initialContent: "A"
    };
    const firstAdapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    const first = await firstAdapter.openMessageStream(options);
    await expect(first.append("B")).rejects.toMatchObject({ httpStatus: 0 });
    expect(first.state).toBe("uncertain");
    await expect(firstAdapter.getOutboxStatus("stream-job-1")).resolves.toBe(
      "uncertain"
    );

    const restartedAdapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    const restored = await restartedAdapter.openMessageStream(options);
    expect(restored.state).toBe("uncertain");
    expect(restored.index).toBe(1);
    await restored.retry();
    await restored.abort("done");

    expect(restored.state).toBe("aborted");
    await expect(
      restartedAdapter.getOutboxStatus("stream-job-1")
    ).resolves.toBe("sent");
    expect(bodies.map((body) => body.index)).toEqual([0, 1, 1, 2]);
    expect(bodies.slice(1, 3).map((body) => body.stream_msg_id)).toEqual([
      "stream-1",
      "stream-1"
    ]);
  });

  it("uploads large local media in ordered parts and reuses unexpired file_info", async () => {
    const requests: Array<{
      url: string;
      method: string | undefined;
      body?: Record<string, unknown>;
      bytes?: number;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        if (url.startsWith("https://upload.example.com/")) {
          requests.push({
            url,
            method: init?.method,
            bytes: (init?.body as Uint8Array | undefined)?.byteLength ?? 0
          });
          return new Response("", { status: 200 });
        }
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        requests.push({
          url,
          method: init?.method,
          ...(body ? { body } : {})
        });
        if (url.endsWith("/upload_prepare")) {
          return new Response(
            JSON.stringify({
              upload_id: "upload-1",
              block_size: String(3 * 1024 * 1024),
              parts: [
                {
                  index: 0,
                  presigned_url: "https://upload.example.com/part-0",
                  block_size: String(3 * 1024 * 1024)
                },
                {
                  index: 1,
                  presigned_url: "https://upload.example.com/part-1",
                  block_size: String(3 * 1024 * 1024)
                }
              ],
              upload_config: { concurrency: 1 }
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/files")) {
          return new Response(
            JSON.stringify({ file_info: "large-file", ttl: 300 }),
            { status: 200 }
          );
        }
        if (url.endsWith("/messages")) {
          return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const media = {
      type: "file" as const,
      filename: "large.bin",
      source: {
        type: "data" as const,
        data: new Uint8Array(6 * 1024 * 1024)
      }
    };

    await adapter.send({
      scope: "group",
      conversationId: "group",
      delivery: { type: "active", idempotencyKey: "large-1" },
      content: { media: [media] }
    });
    await adapter.send({
      scope: "group",
      conversationId: "group",
      delivery: { type: "active", idempotencyKey: "large-2" },
      content: { media: [media] }
    });

    expect(
      requests.map((request) => ({
        path: new URL(request.url).pathname,
        method: request.method,
        bytes: request.bytes
      }))
    ).toEqual([
      {
        path: "/v2/groups/group/upload_prepare",
        method: "POST",
        bytes: undefined
      },
      {
        path: "/part-0",
        method: "PUT",
        bytes: 3 * 1024 * 1024
      },
      {
        path: "/v2/groups/group/upload_part_finish",
        method: "POST",
        bytes: undefined
      },
      {
        path: "/part-1",
        method: "PUT",
        bytes: 3 * 1024 * 1024
      },
      {
        path: "/v2/groups/group/upload_part_finish",
        method: "POST",
        bytes: undefined
      },
      {
        path: "/v2/groups/group/files",
        method: "POST",
        bytes: undefined
      },
      {
        path: "/v2/groups/group/messages",
        method: "POST",
        bytes: undefined
      },
      {
        path: "/v2/groups/group/messages",
        method: "POST",
        bytes: undefined
      }
    ]);
  });

  it("uploads async media sources while buffering only one requested part", async () => {
    const uploadedSizes: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        if (url.endsWith("/upload_prepare")) {
          return new Response(
            JSON.stringify({
              upload_id: "stream-upload",
              parts: [
                {
                  index: 0,
                  block_size: "4",
                  presigned_url: "https://upload.example.com/0"
                },
                {
                  index: 1,
                  block_size: "2",
                  presigned_url: "https://upload.example.com/1"
                }
              ]
            }),
            { status: 200 }
          );
        }
        if (url.startsWith("https://upload.example.com/")) {
          uploadedSizes.push(
            (init?.body as Uint8Array | undefined)?.byteLength ?? 0
          );
          return new Response("", { status: 200 });
        }
        if (url.endsWith("/files")) {
          return new Response(JSON.stringify({ file_info: "stream-file" }), {
            status: 200
          });
        }
        if (url.endsWith("/messages")) {
          return new Response(JSON.stringify({ id: "sent" }), { status: 200 });
        }
        return new Response(null, { status: 204 });
      })
    );
    async function* source(): AsyncIterable<Uint8Array> {
      yield new Uint8Array([1, 2]);
      yield new Uint8Array([3, 4, 5]);
      yield new Uint8Array([6]);
    }
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    await adapter.send({
      scope: "direct",
      conversationId: "user",
      delivery: { type: "active", idempotencyKey: "stream-media" },
      content: {
        media: [
          {
            type: "file",
            source: {
              type: "stream",
              stream: source(),
              size: 6,
              checksums: [
                { algorithm: "md5", digest: "0".repeat(32) },
                { algorithm: "sha1", digest: "1".repeat(40) },
                {
                  algorithm: "md5",
                  digest: "2".repeat(32),
                  bytes: 10_002_432
                }
              ]
            }
          }
        ]
      }
    });

    expect(uploadedSizes).toEqual([4, 2]);
  });
});

describe("QqOfficialAdapter gateway lifecycle", () => {
  it("recognizes self mentions in full group message events", async () => {
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      receiveAllGroupMessages: true
    });
    let received: IncomingMessage | undefined;
    const internal = adapter as unknown as {
      onMessage?: (message: IncomingMessage) => Awaitable<void>;
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    internal.onMessage = (message) => {
      received = message;
    };

    await internal.handleDispatch({
      op: 0,
      s: 43,
      id: "event-43",
      t: "GROUP_MESSAGE_CREATE",
      d: {
        id: "message-43",
        content: "<@!bot-openid_123> /ping",
        group_openid: "group-1",
        author: { member_openid: "user-1" },
        mentions: [
          {
            member_openid: "bot-openid_123",
            nickname: "UMX Bot",
            is_you: true
          }
        ]
      }
    });

    expect(received).toMatchObject({
      content: "<@!bot-openid_123> /ping",
      botMentioned: true,
      mentions: [{ id: "bot-openid_123", name: "UMX Bot" }]
    });
    expect(adapter.getDiagnostics().gateway.lastMessage).toMatchObject({
      event: "GROUP_MESSAGE_CREATE",
      botMentioned: true,
      contentLength: "<@!bot-openid_123> /ping".length,
      payloadShape: {
        content: "string",
        mentions: {
          type: "array",
          length: 1,
          itemShapes: [{ is_you: true }]
        }
      }
    });
  });

  it("does not treat an at-all group event as a bot mention", async () => {
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const received: IncomingMessage[] = [];
    const internal = adapter as unknown as {
      onMessage?: (message: IncomingMessage) => Awaitable<void>;
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    internal.onMessage = (message) => {
      received.push(message);
    };

    await internal.handleDispatch({
      op: 0,
      s: 44,
      id: "event-at-all",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-at-all",
        content: "@全体成员 开会了",
        group_openid: "group-1",
        author: { member_openid: "user-1" },
        mentions: [
          {
            id: "all",
            nickname: "全体成员",
            is_you: false
          }
        ]
      }
    });
    await internal.handleDispatch({
      op: 0,
      s: 45,
      id: "event-at-bot",
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "message-at-bot",
        content: "<@!bot-openid_123> /ping",
        group_openid: "group-1",
        author: { member_openid: "user-1" },
        mentions: [
          {
            member_openid: "bot-openid_123",
            nickname: "UMX Bot",
            is_you: true
          }
        ]
      }
    });

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({
      content: "@全体成员 开会了",
      botMentioned: false,
      mentions: [{ id: "all", name: "全体成员" }]
    });
    expect(received[1]).toMatchObject({
      content: "<@!bot-openid_123> /ping",
      botMentioned: true,
      mentions: [{ id: "bot-openid_123", name: "UMX Bot" }]
    });
  });

  it.each([
    {
      name: "at-all marked by scope",
      mentions: [{ scope: "all", is_you: true }],
      botMentioned: false
    },
    {
      name: "at-all marked by id",
      mentions: [{ id: "all", nickname: "全体成员", is_you: true }],
      botMentioned: false
    },
    {
      name: "at-all together with an explicit bot mention",
      mentions: [
        { scope: "all", is_you: true },
        { scope: "single", member_openid: "bot-openid_123", is_you: true }
      ],
      botMentioned: true
    }
  ])("resolves botMentioned for $name", ({ mentions, botMentioned }) => {
    for (const event of [
      "GROUP_AT_MESSAGE_CREATE",
      "GROUP_MESSAGE_CREATE"
    ] as const) {
      const mapped = mapIncomingMessage(
        {
          op: 0,
          t: event,
          d: {
            id: "message-at-all",
            content: "@全体成员",
            group_openid: "group-1",
            author: { member_openid: "user-1" },
            mentions
          }
        },
        event,
        { platform: "qq-official" }
      );
      expect(mapped).toMatchObject({ ok: true, message: { botMentioned } });
    }
  });

  it("exposes quoted message content to plugins", async () => {
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      receiveAllGroupMessages: true
    });
    let received: IncomingMessage | undefined;
    const internal = adapter as unknown as {
      onMessage?: (message: IncomingMessage) => Awaitable<void>;
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    internal.onMessage = (message) => {
      received = message;
    };

    await internal.handleDispatch({
      op: 0,
      s: 44,
      id: "event-44",
      t: "GROUP_MESSAGE_CREATE",
      d: {
        id: "message-44",
        content: "<@!bot-openid_123> 这是谁",
        group_openid: "group-1",
        author: { member_openid: "user-1" },
        mentions: [{ member_openid: "bot-openid_123", is_you: true }],
        message_type: 103,
        msg_elements: [
          {
            msg_idx: "REFIDX_original",
            message_type: 0,
            content: "黑流树海特种一抓",
            attachments: [
              {
                url: "https://example.com/quoted.png",
                filename: "quoted.png"
              }
            ]
          }
        ]
      }
    });

    expect(received?.quote).toEqual({
      content: "黑流树海特种一抓",
      referenceId: "REFIDX_original",
      attachments: [
        {
          url: "https://example.com/quoted.png",
          filename: "quoted.png"
        }
      ]
    });
  });

  it("maps lifecycle events and preserves event_id", async () => {
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const events: Array<{ event: string; payload: unknown }> = [];
    const internal = adapter as unknown as {
      onEvent?: <K extends Exclude<keyof BotEvents, "message.created">>(
        event: K,
        payload: BotEvents[K]
      ) => Awaitable<void>;
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    internal.onEvent = async (event, payload) => {
      events.push({ event, payload });
    };

    await internal.handleDispatch({
      op: 0,
      id: "event-friend",
      s: 9,
      t: "FRIEND_ADD",
      d: { openid: "user-1", timestamp: 1_700_000_000 }
    });
    await internal.handleDispatch({
      op: 0,
      id: "event-unknown",
      s: 10,
      t: "NEW_QQ_EVENT",
      d: { value: true }
    });

    expect(events[0]).toMatchObject({
      event: "contact.added",
      payload: {
        platform: "qq-official",
        userId: "user-1",
        eventId: "event-friend"
      }
    });
    expect(events[1]).toMatchObject({
      event: "platform.event",
      payload: {
        type: "NEW_QQ_EVENT",
        eventId: "event-unknown",
        sequence: 10
      }
    });
  });

  it("maps callback button data and acknowledges the interaction", async () => {
    const requests: Array<{
      url: string;
      method?: string | undefined;
      body?: unknown;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        requests.push({
          url: String(input),
          method: init?.method,
          body: init?.body ? JSON.parse(String(init.body)) : undefined
        });
        return new Response("{}", { status: 200 });
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    const events: Array<{ event: string; payload: unknown }> = [];
    const internal = adapter as unknown as {
      onEvent?: (event: string, payload: unknown) => Awaitable<void>;
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    internal.onEvent = async (event, payload) => {
      events.push({ event, payload });
    };

    await internal.handleDispatch({
      op: 0,
      id: "evt-1",
      s: 3,
      t: "INTERACTION_CREATE",
      d: {
        id: "interaction-1",
        group_openid: "group-1",
        group_member_openid: "member-1",
        data: { resolved: { button_data: "plug:refresh:42", button_id: "btn" } }
      }
    });
    await internal.handleDispatch({
      op: 0,
      id: "evt-2",
      s: 4,
      t: "INTERACTION_CREATE",
      d: { id: "interaction-2", user_openid: "user-1" }
    });

    expect(events[0]).toMatchObject({
      event: "interaction.created",
      payload: {
        scope: "group",
        conversationId: "group-1",
        interactionId: "interaction-1",
        data: "plug:refresh:42",
        buttonId: "btn"
      }
    });
    expect(events[1]?.payload).not.toHaveProperty("data");
    expect(requests.map((request) => [request.method, request.url])).toEqual([
      ["PUT", "https://api.bot.qq.com/interactions/interaction-1"],
      ["PUT", "https://api.bot.qq.com/interactions/interaction-2"]
    ]);
    expect(requests[0]?.body).toEqual({ code: 0 });
  });

  it("keeps handling the press when the interaction ack fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).includes("getAppAccessToken")) {
          return new Response(
            JSON.stringify({ access_token: "token", expires_in: 7200 }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ message: "nope" }), {
          status: 500
        });
      })
    );
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger()
    });
    let delivered = 0;
    const internal = adapter as unknown as {
      onEvent?: (event: string, payload: unknown) => Awaitable<void>;
      handleDispatch(payload: unknown): Promise<void>;
    };
    internal.onEvent = async () => {
      delivered += 1;
    };
    await internal.handleDispatch({
      op: 0,
      id: "evt-3",
      s: 5,
      t: "INTERACTION_CREATE",
      d: { id: "interaction-3", user_openid: "user-1" }
    });
    expect(delivered).toBe(1);
  });

  it("persists delivery rejection and blocks later active sends locally", async () => {
    const store = new TestStore();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    const internal = adapter as unknown as {
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    await internal.handleDispatch({
      op: 0,
      t: "GROUP_MSG_REJECT",
      d: { group_openid: "group-1" }
    });

    await expect(
      adapter.send({
        scope: "group",
        conversationId: "group-1",
        delivery: { type: "active", idempotencyKey: "blocked-1" },
        content: "hello"
      })
    ).rejects.toMatchObject({
      kind: "delivery_rejected",
      retryable: false
    });
    await expect(
      adapter.getDeliveryStatus({
        platform: "qq-official",
        scope: "group",
        conversationId: "group-1"
      })
    ).resolves.toBe("disabled");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry a message whose handler already failed", async () => {
    const store = new TestStore();
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    let calls = 0;
    const internal = adapter as unknown as {
      onMessage?: (message: IncomingMessage) => Awaitable<void>;
      handleDispatch(payload: {
        op: number;
        id?: string;
        s?: number;
        t?: string;
        d?: unknown;
      }): Promise<void>;
    };
    internal.onMessage = async () => {
      calls += 1;
      throw new Error("injected handler failure");
    };
    const payload = {
      op: 0,
      s: 42,
      id: "event-42",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "message-1",
        content: "hello",
        author: { user_openid: "user-1" }
      }
    };

    await expect(internal.handleDispatch(payload)).rejects.toThrow(
      "injected handler failure"
    );
    // A Resume replay of the same message is deduplicated, not retried: one
    // poison message must not be able to wedge the Gateway.
    await internal.handleDispatch(payload);
    expect(calls).toBe(1);
  });

  it("deduplicates a replay across a restart when the store can list keys", async () => {
    // A listable store is required: without key enumeration the processed-id
    // table could never be pruned, so the deduplicator stays in memory only.
    const store = new ListableMemoryStore();
    const payload = {
      op: 0,
      s: 42,
      id: "event-42",
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "message-1",
        content: "hello",
        author: { user_openid: "user-1" }
      }
    };
    type Internal = {
      onMessage?: (message: IncomingMessage) => Awaitable<void>;
      handleDispatch(input: typeof payload): Promise<void>;
      deduplicator: { restore(): Promise<void>; settle(): Promise<void> };
    };

    const first = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    const firstInternal = first as unknown as Internal;
    let calls = 0;
    firstInternal.onMessage = () => {
      calls += 1;
    };
    await firstInternal.handleDispatch(payload);
    await firstInternal.deduplicator.settle();
    expect(calls).toBe(1);

    // A fresh adapter over the same store stands in for a restarted process.
    const second = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });
    const secondInternal = second as unknown as Internal;
    secondInternal.onMessage = () => {
      calls += 1;
    };
    await secondInternal.deduplicator.restore();
    await secondInternal.handleDispatch(payload);
    expect(calls).toBe(1);
  });

  it("refuses to resend a message an operator marked as delivered", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const store = new TestStore();
    // What `scripts/outbox.mjs resolve --as sent` leaves behind: status sent,
    // and no receipt, because the original send's outcome was never known.
    await store.set("adapter:qq-official:app:outbox:daily-report", {
      status: "sent",
      updatedAt: "2026-11-21T00:00:00.000Z",
      resolvedBy: "scripts/outbox.mjs"
    });
    const adapter = new QqOfficialAdapter({
      appId: "app",
      clientSecret: "secret",
      logger: new AdapterTestLogger(),
      gatewayStateStore: store
    });

    await expect(
      adapter.send({
        scope: "direct",
        conversationId: "user",
        delivery: { type: "active", idempotencyKey: "daily-report" },
        content: "hello"
      })
    ).rejects.toThrow(/marked as delivered by an operator/u);
    // Nothing may reach QQ: that is the whole point of the record.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
