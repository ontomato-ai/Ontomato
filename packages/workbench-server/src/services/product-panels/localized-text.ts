/** The reader's best translation, falling back through the base language and English to the first written one. */
export function localizedText(values: Record<string, string> | undefined, locale?: string) {
  if (!values) return undefined;
  const language = locale?.split("-")[0];
  return (locale && values[locale]) || (language && values[language]) || values.en || Object.values(values)[0];
}
