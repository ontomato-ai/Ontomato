/** Input and render budgets of the first browser preview release. Renderers and tests read these values only from here. */
export const PPTX_INPUT_LIMIT_BYTES = 10_485_760;
export const DOCX_INPUT_LIMIT_BYTES = 8_388_608;
export const PDF_INPUT_LIMIT_BYTES = 8_388_608;
export const OFFICE_ZIP_LIMITS = Object.freeze({
  maxUncompressedSize: 16_777_216,
  maxEntries: 2_000,
});
export const OFFICE_RENDER_TIMEOUT_MS = 10_000;
