import { writeModelPack } from '../src/authoring/pack'
import { skullHoodieGirl } from './skull-hoodie-girl/source'
import { whiteFox } from './white-fox'

const [example, directory] = process.argv.slice(2)
if (!directory || (example !== 'white-fox' && example !== 'skull-hoodie-girl'))
  throw new Error('YSM_EXAMPLE_ARGUMENTS_INVALID')
await writeModelPack(directory, example === 'white-fox' ? whiteFox() : skullHoodieGirl())
