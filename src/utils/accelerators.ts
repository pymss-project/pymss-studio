import type { AcceleratorInfo, EnvInfo } from '@/stores/app'

/** Display names of accelerator kinds. A kind added by a later pymss falls back to its upper-case id. */
const ACCELERATOR_LABELS: Record<string, string> = {
  cuda: 'CUDA',
  rocm: 'ROCm',
  xpu: 'XPU',
  npu: 'Ascend NPU',
  musa: 'Moore Threads MUSA',
  mlu: 'Cambricon MLU',
  gcu: 'Enflame GCU',
  supa: 'Biren SUPA',
  mlx: 'Apple MLX',
  mps: 'Apple MPS',
}

/** Vendor stacks that drive their GPUs through torch's CUDA or HIP API are named after the hardware. */
const CUDA_VENDOR_LABELS: Record<string, string> = {
  hygon: 'Hygon DCU',
  iluvatar: 'Iluvatar CoreX',
  metax: 'MetaX',
  enflame: 'Enflame GCU',
  biren: 'Biren SUPA',
  mlu: 'Cambricon MLU',
  ascend: 'Ascend NPU',
}

export function acceleratorLabel(accelerator: Pick<AcceleratorInfo, 'backend' | 'vendor'>): string {
  if ((accelerator.backend === 'cuda' || accelerator.backend === 'rocm') && CUDA_VENDOR_LABELS[accelerator.vendor]) {
    return CUDA_VENDOR_LABELS[accelerator.vendor]
  }
  return ACCELERATOR_LABELS[accelerator.backend] || accelerator.backend.toUpperCase()
}

/** Accelerators the runtime can run inference on, in the worker's order of preference. */
export function availableAccelerators(env: EnvInfo | null | undefined): AcceleratorInfo[] {
  return (env?.accelerators || []).filter(accelerator => accelerator.available)
}

/** Short status text such as `CUDA (2)` or `Apple MLX`. */
export function acceleratorSummary(accelerator: AcceleratorInfo): string {
  const label = acceleratorLabel(accelerator)
  return accelerator.devices.length ? `${label} (${accelerator.devices.length})` : label
}

/** The first probe error of an accelerator that was found but could not be used. */
export function acceleratorProbeError(env: EnvInfo | null | undefined): string | undefined {
  return env?.accelerators?.find(accelerator => !accelerator.available && accelerator.error)?.error
}

/** Whether `kind` names an accelerator Studio can address, either a known kind or one the runtime reported. */
export function isAcceleratorKind(kind: string, env: EnvInfo | null | undefined): boolean {
  return Object.prototype.hasOwnProperty.call(ACCELERATOR_LABELS, kind)
    || Boolean(env?.accelerators?.some(accelerator => accelerator.backend === kind))
}

/** The worker device for a selected kind. A ROCm build exposes its GPUs through torch's CUDA API. */
export function workerDeviceForKind(kind: string): string {
  return kind === 'rocm' ? 'cuda' : kind
}

const WORKFLOW_DEVICE_LABELS: Record<string, string> = {
  auto: 'Auto',
  cpu: 'CPU',
  cuda: 'CUDA',
  xpu: 'XPU',
  mps: 'MPS',
  mlx: 'MLX',
}

/**
 * Device choices for a workflow definition. Definitions are shared between machines, so the list is
 * not narrowed to this runtime; `auto` covers the vendor accelerators. A saved kind outside the
 * common set, such as `npu`, stays listed so it is shown and can be kept.
 */
export function workflowDeviceOptions(current?: string | null): Array<{ label: string; value: string }> {
  const kinds = Object.keys(WORKFLOW_DEVICE_LABELS)
  if (current && !kinds.includes(current)) kinds.push(current)
  return kinds.map(kind => ({ label: WORKFLOW_DEVICE_LABELS[kind] || acceleratorLabel({ backend: kind, vendor: '' }), value: kind }))
}
