import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMulmoScriptFromText } from "../../src/tools/create_mulmo_script_from_url.js";
import { getScriptFromPromptTemplate, readTemplatePrompt } from "../../src/utils/file.js";
import { mulmoScriptSchema } from "../../src/types/schema.js";
import { generateValidatedSnsShortPlan, validateSnsShortPlan } from "../../src/sns-video/planning/validate_sns_short.js";
import { assertGroqFreePlanConfigured, GROQ_FREE_PLANNING_MODEL } from "../../src/sns-video/safety/free_planning.js";

test("the SNS variable-cut prompt template reuses MulmoCast's existing prompt template and schema", () => {
  const template = getScriptFromPromptTemplate("sns_video_short");
  assert.ok(template);
  assert.match(readTemplatePrompt("sns_video_short"), /cloudflare_free/);
  assert.match(readTemplatePrompt("sns_video_short"), /imageParams.style/);
  assert.match(readTemplatePrompt("sns_video_short"), /moviePromptだけを変更しても静止画は変わらない/);
  assert.equal(template.beats.length, 3);
  assert.equal(template.canvasSize.width, 720);
  assert.equal(template.movieParams.provider, "mock");
  assert.equal(template.audioParams.suppressSpeech, true);
  assert.equal(GROQ_FREE_PLANNING_MODEL, "openai/gpt-oss-20b");
});

test("existing GraphAI text-to-script works with the variable-cut template, without using any external LLM", async () => {
  const template = getScriptFromPromptTemplate("sns_video_short");
  assert.ok(template);
  const fixture = {
    ...template,
    title: "室内楽の夜",
    beats: template.beats.map((beat, index) => ({
      ...beat,
      imagePrompt: `Cinematic classical concert scene ${index + 1} with a piano and violin, no text`,
      moviePrompt: `Slow cinematic camera movement around a concert stage, scene ${index + 1}`,
    })),
  };
  const outDirPath = mkdtempSync(join(tmpdir(), "sns-groq-offline-"));
  try {
    let calls = 0;
    const output = await createMulmoScriptFromText(
      "架空の室内楽コンサート。ピアノとヴァイオリン。",
      { llm: "mock", templateName: "sns_video_short", urls: [], outDirPath, cacheDirPath: join(outDirPath, "cache"), filename: "plan-test" },
      async () => {
        calls += 1;
        return { text: ["```json", JSON.stringify(fixture), "```"].join(String.fromCharCode(10)) };
      },
    );
    const script = validateSnsShortPlan(mulmoScriptSchema.parse(JSON.parse(readFileSync(output, "utf8"))));
    assert.equal(calls, 1);
    assert.equal(script.beats.length, 3);
    assert.equal(script.beats[1].moviePrompt?.includes("cinematic"), true);
  } finally {
    rmSync(outDirPath, { recursive: true, force: true });
  }
});

test("unsafe or placeholder plans are rejected before any downstream paid provider can run", () => {
  const template = getScriptFromPromptTemplate("sns_video_short");
  assert.ok(template);
  const withPrompts = {
    ...template,
    beats: template.beats.map((beat) => ({ ...beat, imagePrompt: "A concert stage", moviePrompt: "Slow camera pan" })),
  };
  const safe = mulmoScriptSchema.parse(withPrompts);
  assert.doesNotThrow(() => validateSnsShortPlan(safe));
  const withShortVoice = mulmoScriptSchema.parse({
    ...withPrompts,
    beats: withPrompts.beats.map((beat) => ({ ...beat, text: "美しい音楽をお楽しみください。" })),
  });
  assert.doesNotThrow(() => validateSnsShortPlan(withShortVoice));
  const voiceTooLong = mulmoScriptSchema.parse({
    ...withPrompts,
    beats: [{ ...withPrompts.beats[0], text: "あ".repeat(91) }],
  });
  assert.throws(() => validateSnsShortPlan(voiceTooLong), /90 characters/);
  const wrongProvider = mulmoScriptSchema.parse({ ...withPrompts, movieParams: { provider: "replicate" } });
  assert.throws(() => validateSnsShortPlan(wrongProvider), /movie generator/);
  const placeholder = mulmoScriptSchema.parse(template);
  assert.throws(() => validateSnsShortPlan(placeholder), /real image prompt/);
  const injectedAudio = mulmoScriptSchema.parse({ ...withPrompts, audioParams: { suppressSpeech: false } });
  assert.throws(() => validateSnsShortPlan(injectedAudio), /audio/);
  const fourShots = mulmoScriptSchema.parse({
    ...withPrompts,
    beats: [...withPrompts.beats, { ...withPrompts.beats[0], id: "shot_04", duration: 5 }],
  });
  assert.doesNotThrow(() => validateSnsShortPlan(fourShots));
  const tooMany = mulmoScriptSchema.parse({
    ...withPrompts,
    beats: Array.from({ length: 13 }, (_, i) => ({ ...withPrompts.beats[0], id: `shot_${i + 1}`, duration: 2 })),
  });
  assert.throws(() => validateSnsShortPlan(tooMany), /1-12 beats/);
  const repeated = mulmoScriptSchema.parse({
    ...withPrompts,
    beats: [...withPrompts.beats, { ...withPrompts.beats[0] }],
  });
  assert.throws(() => validateSnsShortPlan(repeated), /unique nonempty id/);
  const tooLong = mulmoScriptSchema.parse({
    ...withPrompts,
    beats: [{ ...withPrompts.beats[0], duration: 30 }],
  });
  assert.throws(() => validateSnsShortPlan(tooLong), /1-15 seconds/);
});

test("Groq Free Plan and API key must both be explicitly provided, without using the API", () => {
  assert.throws(() => assertGroqFreePlanConfigured({ GROQ_API_KEY: "dummy" }), /CONFIRMED/);
  assert.throws(() => assertGroqFreePlanConfigured({ SNS_VIDEO_GROQ_FREE_PLAN_CONFIRMED: "1" }), /API key/);
  assert.doesNotThrow(() => assertGroqFreePlanConfigured({ GROQ_API_KEY: "dummy", SNS_VIDEO_GROQ_FREE_PLAN_CONFIRMED: "1" }));
});

test("invalid cut durations trigger one corrective planning retry", async () => {
  const template = getScriptFromPromptTemplate("sns_video_short");
  assert.ok(template);
  const valid = mulmoScriptSchema.parse({
    ...template,
    beats: template.beats.map((beat, index) => ({ ...beat, imagePrompt: `Concert stage shot ${index + 1}`, moviePrompt: "Pan" })),
  });
  const bad = { ...valid, beats: [{ ...valid.beats[0], duration: 20 }, ...valid.beats.slice(1)] };
  const prompts: string[] = [];
  const result = await generateValidatedSnsShortPlan("元の依頼", async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? bad : valid;
  });
  assert.equal(result, valid);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /元の依頼/);
  assert.match(prompts[1], /duration must be 1-15 seconds/);

  let calls = 0;
  await assert.rejects(
    generateValidatedSnsShortPlan("brief", async () => {
      calls++;
      return bad;
    }),
    /duration must be 1-15 seconds/,
  );
  assert.equal(calls, 2);
  calls = 0;
  const unsafe = mulmoScriptSchema.parse({ ...valid, movieParams: { provider: "replicate" } });
  await assert.rejects(
    generateValidatedSnsShortPlan("brief", async () => {
      calls++;
      return unsafe;
    }),
    /movie generator/,
  );
  assert.equal(calls, 1);
});

test("duplicate still prompts trigger one corrective retry, even with different movie prompts", async () => {
  const template = getScriptFromPromptTemplate("sns_video_short");
  assert.ok(template);
  const scenes = ["Wide shot of the concert hall and audience", "Close up of the violinist's fingers playing", "Musicians bow to the audience from the stage"];
  const valid = mulmoScriptSchema.parse({
    ...template,
    imageParams: { ...template.imageParams, style: "Warm cinematic light, consistent concert hall" },
    beats: template.beats.map((beat, index) => ({ ...beat, imagePrompt: scenes[index], moviePrompt: `Camera move ${index + 1}` })),
  });
  const duplicate = {
    ...valid,
    beats: [valid.beats[0], valid.beats[1], { ...valid.beats[2], imagePrompt: "  WIDE SHOT of the concert hall and audience!  " }],
  };
  const prompts: string[] = [];
  const result = await generateValidatedSnsShortPlan("室内楽のコンサート", async (prompt) => {
    prompts.push(prompt);
    return prompts.length === 1 ? duplicate : valid;
  });
  assert.equal(result, valid);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /duplicate image prompt from beat 1/);
  let calls = 0;
  await assert.rejects(
    generateValidatedSnsShortPlan("brief", async () => {
      calls++;
      return duplicate;
    }),
    /duplicate image prompt/,
  );
  assert.equal(calls, 2);
  // A user-authored plan may intentionally reuse a still.
  assert.doesNotThrow(() => validateSnsShortPlan(duplicate));
  // A one-beat video is also valid.
  const single = { ...valid, beats: [valid.beats[0]] };
  assert.equal(await generateValidatedSnsShortPlan("one shot", async () => single), single);
});
