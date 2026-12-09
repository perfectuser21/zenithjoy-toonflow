import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm } from "@toonflow/file";

test("speaker analysis only submits after tenant model authorization and wallet reservation", async () => {
  const root = await mkdtemp(join(tmpdir(), "toonflowSpeakerBilling"));
  const server = fileURLToPath(new URL("../../..", import.meta.url));
  try {
    execFileSync(process.execPath, ["-e", `
      import assert from "node:assert/strict";
      import { randomUUID } from "node:crypto";
      import { join } from "node:path";
      import { readFile, writeFile } from "@toonflow/file";
      import { createMultiTenant } from "@toonflow/multi-tenant-auth";
      import conf from "@/utils/conf";
      import { modelGateway } from "@/utils/multiTenant/gateway";
      import { transcribeSpeakerAudio } from "@/utils/media/scriptDiarization";

      const root = process.env.TOONFLOW_DATA_DIR;
      conf.set("settings.multiTenantEnabled", true);
      const auth = createMultiTenant(root);
      const password = "speaker-billing-password";
      await auth.setup("speaker-billing-admin", password);
      const owner = await auth.createUser("speaker-billing-owner", password);
      const other = await auth.createUser("speaker-billing-other", password);
      const sample = join(root, "speech.wav");
      await writeFile(sample, "fixture speech");
      const asr = { id: randomUUID(), publicId: "openrouter-speaker-transcription", label: "说话人识别", type: "audio",
        enabled: true, target: "backend", providerId: "openRouterTts", upstreamModelId: "elevenlabs/scribe-v2",
        allowedUserIds: [owner.id], costPrice: null, salePrice: { currency: "CNY", mode: "perRequest", amount: "0.01" } };
      let submissions = 0;
      let expectedChargeId;
      let vendorStatus = 200;
      globalThis.fetch = async (url, init) => {
        assert.equal(url, "https://openrouter.ai/api/v1/audio/transcriptions");
        assert.equal(init.headers.Authorization, "Bearer speaker-billing-fixture");
        assert.equal(init.body.get("model"), "elevenlabs/scribe-v2");
        const charge = await modelGateway.getCharge(expectedChargeId, owner.id);
        assert.equal(charge.status, "reserved");
        submissions++;
        return Response.json({ text: "甲乙甲", words: [
          { word: "甲", start: 0, end: 1, speaker: 0 }, { word: "乙", start: 1, end: 2, speaker: 1 },
          { word: "甲", start: 2, end: 3, speaker: 0 },
        ] }, { status: vendorStatus });
      };
      const signal = new AbortController().signal;
      const context = { actor: { ...owner, role: "user" }, requestId: randomUUID(), scope: root, sourceRevision: "a".repeat(64), authorize: async () => {} };
      const send = value => transcribeSpeakerAudio(sample, signal, value);
      await assert.rejects(send(context), { status: 404 });
      let revision = (await modelGateway.read()).revision;
      const source = await readFile("../../packages/providers/src/media/openRouterTts.ts", "utf8");
      const provider = { kind: "media", id: "openRouterTts", label: "OpenRouter", config: { apiKey: "speaker-billing-fixture" }, source };
      revision = (await modelGateway.saveProviders([provider], revision)).revision;
      await modelGateway.save([asr], revision);
      await assert.rejects(send({ ...context, actor: { ...other, role: "user" } }), { status: 403 });
      await assert.rejects(send(context), { status: 402 });
      assert.equal(submissions, 0);
      await modelGateway.credit({ userId: owner.id, currency: "CNY", amount: "1", requestId: randomUUID() });
      expectedChargeId = context.requestId;
      assert.deepEqual((await send(context)).segments.map(turn => turn.speaker), ["speaker_0", "speaker_1", "speaker_0"]);
      assert.equal((await modelGateway.getCharge(expectedChargeId, owner.id)).status, "settled");
      await assert.rejects(send(context), { status: 409 });
      vendorStatus = 429;
      expectedChargeId = randomUUID();
      await assert.rejects(send({ ...context, requestId: expectedChargeId }), { status: 429 });
      assert.equal((await modelGateway.getCharge(expectedChargeId, owner.id)).status, "released");
      vendorStatus = 503;
      expectedChargeId = randomUUID();
      await assert.rejects(send({ ...context, requestId: expectedChargeId }), { status: 502 });
      assert.equal((await modelGateway.getCharge(expectedChargeId, owner.id)).status, "reserved");
      assert.equal(submissions, 3);
    `], { cwd: server, env: { ...process.env, TOONFLOW_DATA_DIR: root, NODE_ENV: "production" }, timeout: 20_000, stdio: "pipe" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);
