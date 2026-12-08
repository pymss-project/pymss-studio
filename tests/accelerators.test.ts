import assert from 'node:assert/strict'
import test from 'node:test'

import { acceleratorLabel } from '../src/utils/accelerators.ts'

test('vendor stacks on the CUDA or HIP API are labelled with the hardware name', () => {
  assert.equal(acceleratorLabel({ backend: 'cuda', vendor: 'nvidia' }), 'CUDA')
  assert.equal(acceleratorLabel({ backend: 'cuda', vendor: 'iluvatar' }), 'Iluvatar CoreX')
  assert.equal(acceleratorLabel({ backend: 'rocm', vendor: 'rocm' }), 'ROCm')
  assert.equal(acceleratorLabel({ backend: 'rocm', vendor: 'hygon' }), 'Hygon DCU')
  assert.equal(acceleratorLabel({ backend: 'npu', vendor: 'ascend' }), 'Ascend NPU')
  assert.equal(acceleratorLabel({ backend: 'tpu', vendor: 'tpu' }), 'TPU')
})
