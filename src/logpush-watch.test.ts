import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { hasLogsSince, watchLogpush } from "./logpush-watch.js";

function key(zone: string, time: string) {
  const compact = time.replace(/[-:]/g, "");
  return `http_requests/${zone}/${compact.slice(0, 8)}/${compact}_${compact}_abc.log.gz`;
}

// Lists like R2: sorted keys after `startAfter`, at most `limit`.
function fakeBucket(keys: string[]) {
  let lists = 0;
  return {
    keys,
    failing: "",
    get lists() {
      return lists;
    },
    async list({ prefix = "", startAfter = "", limit = 1000 }: R2ListOptions) {
      lists++;
      if (this.failing && prefix.includes(this.failing))
        throw new Error("list failed");
      const objects = [...this.keys]
        .sort()
        .filter((k) => k.startsWith(prefix) && k > startAfter)
        .slice(0, limit)
        .map((k) => ({ key: k }));
      return { objects } as unknown as R2Objects;
    },
  };
}

function setup(keys: string[]) {
  const db = new DatabaseSync(":memory:");
  const statement = (sql: string, args: any[] = []): any => ({
    bind: (...bound: any[]) => statement(sql, bound),
    run: async () => db.prepare(sql).run(...args),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  const mails: string[] = [];
  const bucket = fakeBucket(keys);
  const env = {
    DB: {
      prepare: (sql: string) => statement(sql),
      batch: (all: any[]) => Promise.all(all.map((s) => s.run())),
    },
    LOG_BUCKET: bucket,
    TOKEN_ALERT_FROM: "from@example.com",
    TOKEN_ALERT_TO: "to@example.com",
    TOKEN_ALERT_EMAIL: {
      failing: false,
      async send({ subject }: { subject: string }) {
        if (this.failing) throw new Error("refused");
        mails.push(subject);
      },
    },
  };
  return {
    bucket,
    mails,
    email: env.TOKEN_ALERT_EMAIL,
    watch: (time: string) =>
      watchLogpush(env as unknown as Env, new Date(time)),
  };
}

describe("hasLogsSince", () => {
  it("finds newer objects, also after midnight, with one list call", async () => {
    const bucket = fakeBucket([
      key("jdx.dev", "2026-03-01T23:40:00Z"),
      key("jdx.dev", "2026-03-02T00:05:00Z"),
      key("other.dev", "2026-03-09T00:00:00Z"),
    ]);
    const since = (time: string) =>
      hasLogsSince(bucket as unknown as R2Bucket, "jdx.dev", new Date(time));
    assert.equal(await since("2026-03-01T23:30:00.123Z"), true);
    assert.equal(await since("2026-03-01T23:50:00Z"), true);
    assert.equal(await since("2026-03-02T00:10:00Z"), false);
    assert.equal(bucket.lists, 3);
  });
});

describe("watchLogpush", () => {
  const both = (time: string) => [key("jdx.dev", time), key("en.dev", time)];

  it("sends nothing while logs arrive", async () => {
    const { watch, mails } = setup(both("2026-03-01T11:45:00Z"));
    await watch("2026-03-01T12:00:00Z");
    assert.deepEqual(mails, []);
  });

  it("mails once, repeats after 12 hours and says when logs are back", async () => {
    const { watch, mails, bucket } = setup(both("2026-03-01T11:45:00Z"));
    await watch("2026-03-01T12:15:00Z");
    assert.deepEqual(mails, []);
    await watch("2026-03-01T12:30:00Z");
    await watch("2026-03-01T12:45:00Z");
    await watch("2026-03-02T00:15:00Z");
    assert.deepEqual(mails, [
      "[mise-versions] No request logs for jdx.dev and en.dev",
    ]);
    await watch("2026-03-02T00:30:00Z");
    assert.equal(mails.length, 2);
    bucket.keys.push(...both("2026-03-02T00:40:00Z"));
    await watch("2026-03-02T00:45:00Z");
    await watch("2026-03-02T01:00:00Z");
    assert.deepEqual(mails.slice(2), [
      "[mise-versions] Request logs are back for jdx.dev and en.dev",
    ]);
  });

  it("watches each domain on its own", async () => {
    const { watch, mails, bucket } = setup([
      key("jdx.dev", "2026-03-01T11:59:00Z"),
      key("en.dev", "2026-03-01T11:00:00Z"),
    ]);
    await watch("2026-03-01T12:00:00Z");
    await watch("2026-03-01T12:45:00Z");
    bucket.keys.push(key("en.dev", "2026-03-01T12:50:00Z"));
    await watch("2026-03-01T13:00:00Z");
    assert.deepEqual(mails, [
      "[mise-versions] No request logs for en.dev",
      "[mise-versions] No request logs for jdx.dev and en.dev",
      "[mise-versions] Request logs are back for en.dev",
    ]);
  });

  it("tries again when a mail could not be sent", async () => {
    const { watch, mails, email } = setup([]);
    email.failing = true;
    await assert.rejects(watch("2026-03-01T12:00:00Z"), /refused/);
    email.failing = false;
    await watch("2026-03-01T12:15:00Z");
    assert.equal(mails.length, 1);
  });

  it("judges one domain when the other can't be listed", async () => {
    const { watch, mails, bucket } = setup([]);
    bucket.failing = "en.dev";
    await watch("2026-03-01T12:00:00Z");
    assert.deepEqual(mails, ["[mise-versions] No request logs for jdx.dev"]);
    bucket.failing = "jdx.dev";
    await watch("2026-03-01T12:15:00Z");
    // jdx.dev is unknown now, which is not a recovery.
    assert.deepEqual(mails.slice(1), [
      "[mise-versions] No request logs for en.dev",
    ]);
  });

  it("tries a failed recovery mail again", async () => {
    const { watch, mails, email, bucket } = setup([]);
    await watch("2026-03-01T12:00:00Z");
    bucket.keys.push(...both("2026-03-01T12:10:00Z"));
    email.failing = true;
    await assert.rejects(watch("2026-03-01T12:15:00Z"), /refused/);
    email.failing = false;
    await watch("2026-03-01T12:30:00Z");
    assert.deepEqual(mails.slice(1), [
      "[mise-versions] Request logs are back for jdx.dev and en.dev",
    ]);
  });

  it("mails a new stop at once after a recovery mail failed", async () => {
    const { watch, mails, email, bucket } = setup([]);
    await watch("2026-03-01T12:00:00Z");
    bucket.keys.push(...both("2026-03-01T12:10:00Z"));
    email.failing = true;
    await assert.rejects(watch("2026-03-01T12:30:00Z"), /refused/);
    email.failing = false;
    await watch("2026-03-01T12:45:00Z");
    await watch("2026-03-01T13:00:00Z");
    assert.deepEqual(mails.slice(1), [
      "[mise-versions] No request logs for jdx.dev and en.dev",
    ]);
  });
});
