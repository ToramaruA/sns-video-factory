/**
 * Turn a validated variable-cut MulmoScript plan into a still-image preview.
 * Keep the original plan (including moviePrompt) intact for future I2V.
 * This is a narrow, explicit handoff to the existing MulmoCast movie CLI,
 * not a second storyboard schema or a replacement render engine.
 */
import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { imagePrompt } from "../../utils/prompt.js";
import { silent60secPath } from "../../utils/file.js";
import { MulmoScriptMethods } from "../../methods/mulmo_script.js";
import type { MulmoScript } from "../../types/index.js";
import { assertSnsNoPaidApiMovie } from "../safety/no_paid_api.js";
import { CLOUDFLARE_FLUX_MODEL } from "../safety/cloudflare_free_plan.js";
import { validateSnsShortPlan } from "./validate_sns_short.js";

// Only a trusted, operator-supplied local file may enable BGM. Never use a
// URL or a path invented by the LLM. The stock mixer handles both cases.
const localBgm = (env: Record<string, string | undefined>) => {
  const configured = env.SNS_VIDEO_BGM_PATH?.trim();
  if (!configured) return { kind: "path" as const, path: silent60secPath() };
  if (!isAbsolute(configured) || !/\.(mp3|wav|m4a|flac|ogg)$/i.test(configured) || !statSync(configured, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("SNS_VIDEO_BGM_PATH must be an existing absolute local audio file");
  }
  return { kind: "path" as const, path: resolve(configured) };
};

// The stock caption renderer accepts HTML. Treat the LLM's text as plain text.
const captionText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const makeSnsStillPreview = (plan: MulmoScript, env: Record<string, string | undefined>): MulmoScript => {
  validateSnsShortPlan(plan);
  const style = plan.imageParams.style?.trim();
  for (const [index, beat] of plan.beats.entries()) {
    // Match the actual prompt assembled by the original MulmoCast image agent.
    const prompt = imagePrompt({ ...beat, imagePrompt: beat.imagePrompt?.trim() }, style).trim();
    if (prompt.length < 1 || prompt.length > 2048) {
      throw new Error(`Beat ${index + 1}: FLUX image prompt must be 1–2048 characters; refuse before any image request`);
    }
  }

  // Do NOT spread the AI-produced plan: other fields can enable paid TTS,
  // effects, translations, remote media or video generation by accident.
  // MulmoScript remains the sole schema and the original plan is unchanged.
  const bgm = localBgm(env);
  const preview = MulmoScriptMethods.validate({
    $mulmocast: { version: "1.1" },
    title: plan.title,
    lang: "ja",
    canvasSize: { width: 720, height: 1280 },
    imageParams: { provider: "cloudflare_free", model: CLOUDFLARE_FLUX_MODEL, style },
    movieParams: {
      provider: "mock",
      model: "mock-model",
      fillOption: { style: "aspectFill" },
      transition: plan.movieParams.transition ?? { type: "fade", duration: 0.18 },
    },
    // Same-language captions are rendered locally by MulmoCast, not a translation API.
    captionParams: {
      lang: "ja",
      captionSplit: "estimate",
      textSplit: { type: "delimiters" },
      bottomOffset: 14,
      styles: ["font-family: 'Noto Sans CJK JP', sans-serif", "font-size: 40px", "font-weight: 600", "line-height: 1.35"],
    },
    audioParams: {
      suppressSpeech: true,
      introPadding: 0,
      padding: 0,
      closingPadding: 0,
      outroPadding: 0,
      bgm,
      bgmVolume: env.SNS_VIDEO_BGM_PATH?.trim() ? 0.18 : 0,
      ttsVolume: 1,
    },
    beats: plan.beats.map((beat) => ({
      id: beat.id,
      text: captionText(beat.text?.trim() ?? ""),
      duration: beat.duration,
      imagePrompt: beat.imagePrompt?.trim(),
    })),
  });
  // Validate the entire job before calling the original MulmoCast movie CLI.
  assertSnsNoPaidApiMovie(preview, { env });
  return preview;
};
