/**
 * Check the LLM's flexible-cut free SNS storyboard before any API is considered.
 * This is a planning shape check, NOT authorization to render moviePrompt.
 */
import type { MulmoScript } from "../../types/index.js";

export class SnsPlanDurationError extends Error {}

export const validateSnsShortPlan = (script: MulmoScript): MulmoScript => {
  if (script.lang !== "ja" || script.canvasSize.width !== 720 || script.canvasSize.height !== 1280) {
    throw new Error("SNS plan must be Japanese with a 720x1280 portrait canvas");
  }
  if (script.imageParams.provider !== "cloudflare_free" || script.imageParams.model !== "@cf/black-forest-labs/flux-1-schnell") {
    throw new Error("SNS plan must retain the Cloudflare Free image provider");
  }
  if (script.movieParams.provider !== "mock" || script.movieParams.model !== "mock-model" || script.movieParams.generateAudio) {
    throw new Error("SNS planning must not select a real or paid movie generator");
  }
  if (script.audioParams.suppressSpeech !== true || script.audioParams.bgm || script.htmlImageParams) {
    throw new Error("SNS planning must not enable audio, background music or HTML generation");
  }
  // This is a per-run limit on Free-tier image calls, not a fixed storyboard shape.
  if (script.beats.length < 1 || script.beats.length > 12) throw new Error("SNS Free preview requires 1-12 beats per run");
  const ids = new Set<string>();
  let totalSeconds = 0;
  for (const [index, beat] of script.beats.entries()) {
    const label = `Beat ${index + 1}`;
    if (!Number.isFinite(beat.duration) || (beat.duration ?? 0) < 1 || (beat.duration ?? 0) > 15) {
      throw new SnsPlanDurationError(`${label}: duration must be 1-15 seconds (received: ${beat.duration ?? "missing"})`);
    }
    totalSeconds += beat.duration ?? 0;
    if ((beat.text?.length ?? 0) > 90) throw new Error(`${label}: narration text must be at most 90 characters`);
    if (!beat.id?.trim() || ids.has(beat.id)) throw new Error(`${label}: unique nonempty id is required`);
    ids.add(beat.id);
    if (!beat.imagePrompt?.trim() || /^\[.*\]$/.test(beat.imagePrompt)) throw new Error(`${label}: a real image prompt is required`);
    if (!beat.moviePrompt?.trim() || /^\[.*\]$/.test(beat.moviePrompt)) throw new Error(`${label}: a real motion prompt is required`);
    if (beat.image || beat.audio || beat.movieParams || beat.imageParams || beat.htmlPrompt || beat.soundEffectPrompt || beat.enableLipSync) {
      throw new Error(`${label}: live media, media generation overrides and other extras are not allowed in the plan`);
    }
  }
  if (totalSeconds > 60) throw new SnsPlanDurationError(`SNS Free preview total duration must not exceed 60 seconds (received: ${totalSeconds})`);
  return script;
};

// Retry only a bad duration, with the same already-approved free LLM.
// Do not retry authentication, transport or unsafe provider errors.
export const generateValidatedSnsShortPlan = async (
  brief: string,
  generate: (brief: string) => Promise<MulmoScript>,
  onRetry?: (reason: string) => void,
): Promise<MulmoScript> => {
  try {
    return validateSnsShortPlan(await generate(brief));
  } catch (error) {
    if (!(error instanceof SnsPlanDurationError)) throw error;
    onRetry?.(error.message);
    const correction =
      "前回は秒数の制約違反がありました。各beatのdurationは必須の数値（例: 3）で1〜15秒、合計60秒以内。ナレーションの長さも秒数に合わせ、元の依頼を満たすMulmoScript全体を再生成してください。";
    return validateSnsShortPlan(await generate(brief + "\n\n" + correction + "\n" + error.message));
  }
};
