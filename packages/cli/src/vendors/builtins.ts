import type { Vendor } from './vendor.ts'

import { falVendor } from './fal.ts'
import { hfVendor } from './hf.ts'

export const BUILTIN_VENDORS: readonly Vendor[] = [falVendor, hfVendor]
