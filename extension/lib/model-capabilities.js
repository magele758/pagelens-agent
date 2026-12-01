export function isImageGenerationOnlyModel(modelId) {
  return /(?:^|[/:._-])(?:seedream|gpt-image|image-edit)(?:$|[/:._-])/iu.test(String(modelId || "").trim());
}
