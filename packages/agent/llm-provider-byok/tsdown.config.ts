// reuse-exempt: workspace build entrypoints for the provider's two package halves
import { staticLinked } from '../../client/tsdown.client.ts'

export default staticLinked(import.meta.dirname, ['lib/types/client/index.js', 'lib/types/index.js'])
