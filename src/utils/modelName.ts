export function safeModelName(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..'
    && !/[\s\u0000-\u001f/\\<>:"|?*]/.test(name)
    && !name.endsWith('.')
    && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i.test(name)
}

// Resolve collisions across the full picker so filtering never changes a model's label.
export function buildModelCardNames(models: readonly { name: string }[]) {
  const labels = new Map<string, string>()
  // Reserve full filenames before shortening. A collision can restore mix.ckpt
  // even when another file (mix.ckpt.pth) would otherwise claim that label.
  const owners = new Map<string, string | null>(models.map(({ name }) => [name.toLowerCase(), null]))
  for (const { name } of models) {
    const label = name.replace(/\.(?:ckpt|pth|pt|th|onnx|safetensors)$/i, '') || name
    const key = label.toLowerCase()
    const previous = owners.get(key)
    if (previous) labels.set(previous, previous)
    labels.set(name, previous === undefined ? label : name)
    owners.set(key, name)
  }
  return labels
}
