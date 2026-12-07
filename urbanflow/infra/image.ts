// The gate image is taken by digest only, never by tag.
export const DIGEST = /^sha256:[0-9a-f]{64}$/;
// docker.litellm.ai/berriai/litellm:v1.112.2, the latest release on 2026-12-08. To move to another release, change the
// digest and the tag in this comment together, then run urbanflow/clerk-gate/e2e/run.sh, which runs this image.
export const LITELLM_IMAGE =
  "docker.litellm.ai/berriai/litellm@sha256:3c608333c550304e7fbfa2bcfc0cb9d6a901bba99d9b797d0ea1e3dcb268ed6f";
