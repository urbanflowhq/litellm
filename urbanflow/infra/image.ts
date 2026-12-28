// The gate image is taken by digest only, never by tag.
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
// docker.litellm.ai/berriai/litellm:v1.112.9, the latest 1.112 patch on 2026-12-28. To move to another release, change
// the digest and the tag in this comment together, then run urbanflow/clerk-gate/e2e/run.sh, which runs this image.
export const LITELLM_IMAGE =
  "docker.litellm.ai/berriai/litellm@sha256:ce8b88299038cd2edeead957e7dd93612b3598e6b33b41be98d85f91998f0ff9";
