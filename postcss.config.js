import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import valueParser from 'postcss-value-parser'

// Older workspace styles use px alongside the rem-based design tokens.
// Normalize their lengths to the same 16px design baseline. Leave viewport
// breakpoints, vendor styles, URLs and hairline borders in their original units.
const workspaceLengths = {
  postcssPlugin: 'neurocrop-workspace-lengths',
  OnceExit(root) {
    root.walkDecls(declaration => {
      const file = declaration.source?.input.file?.replaceAll('\\', '/')
      if (!file?.includes('/src/') || file.includes('/node_modules/') || !declaration.value.includes('px')) return
      const parsed = valueParser(declaration.value)
      parsed.walk(node => {
        if (node.type === 'function' && node.value.toLowerCase() === 'url') return false
        if (node.type !== 'word') return
        const length = valueParser.unit(node.value)
        if (length && length.unit === 'px' && Math.abs(Number(length.number)) > 2) {
          node.value = Number(length.number) / 16 + 'rem'
        }
      })
      declaration.value = parsed.toString()
    })
  },
}

export default { plugins: [tailwindcss(), workspaceLengths, autoprefixer()] }
