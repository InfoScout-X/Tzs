// The root unit lane discovers source tests. Load the recipe suite without adding preset files to the Host TS project.
import { vi } from 'vitest'

await vi.importActual('../../../../presets/recipes/feishu-brief/tests/brief-flow.spec.ts')
