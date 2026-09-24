export interface PlatformConstantsLike {
  Model?: unknown;
  Brand?: unknown;
  Manufacturer?: unknown;
  interfaceIdiom?: unknown;
}

function titleCase(value: string): string {
  return value.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

export function pickDeviceModel(
  os: string,
  constants: PlatformConstantsLike | null | undefined,
): string | null {
  if (os !== "android") {
    return null;
  }

  const model = typeof constants?.Model === "string" ? constants.Model.trim() : "";
  if (!model) return null;

  const brandRaw =
    typeof constants?.Brand === "string" && constants.Brand.trim()
      ? constants.Brand.trim()
      : typeof constants?.Manufacturer === "string"
        ? constants.Manufacturer.trim()
        : "";
  if (!brandRaw) return model;

  const brand = titleCase(brandRaw);
  const alreadyNamed = model.toLowerCase().startsWith(brandRaw.toLowerCase());
  return alreadyNamed ? model : `${brand} ${model}`;
}
