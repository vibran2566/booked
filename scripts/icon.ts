// Draws the Even Hub store icon, docs/icon.png: 24×24, every pixel transparent or
// opaque #F4F4F4, drawn in 2×2 blocks (so this is a 12×12 picture, doubled).
//   node --experimental-strip-types scripts/icon.ts
import { writeFileSync, mkdirSync } from 'node:fs'
import { deflateSync, crc32 } from 'node:zlib'
import assert from 'node:assert'

// A calendar page with a check mark.
const ART = `
..X......X..
XXXXXXXXXXXX
XXXXXXXXXXXX
X..........X
X........X.X
X.......X..X
X......X...X
X.X...X....X
X..X.X.....X
X...X......X
X..........X
XXXXXXXXXXXX`.trim().split('\n')

const S = 24
const on = (x: number, y: number) => ART[y >> 1][x >> 1] === 'X'

// The portal's rule: visible pixels must tile into complete 2×2 blocks.
const used = new Set<number>()
for (let y = 0; y < S; y++)
  for (let x = 0; x < S; x++) {
    if (!on(x, y) || used.has(y * S + x)) continue
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      assert(x + dx < S && y + dy < S && on(x + dx, y + dy) && !used.has((y + dy) * S + x + dx), `pixel ${x},${y} is not in a 2×2 block`)
      used.add((y + dy) * S + x + dx)
    }
  }

const rows = Buffer.alloc(S * (1 + S * 4)) // RGBA, each row starts with filter byte 0
for (let y = 0; y < S; y++)
  for (let x = 0; x < S; x++) if (on(x, y)) rows.set([0xf4, 0xf4, 0xf4, 0xff], y * (1 + S * 4) + 1 + x * 4)

const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}
const ihdr = Buffer.alloc(13)
ihdr.writeUInt32BE(S, 0)
ihdr.writeUInt32BE(S, 4)
ihdr.set([8, 6, 0, 0, 0], 8) // 8-bit RGBA
mkdirSync('docs', { recursive: true })
writeFileSync('docs/icon.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]))
console.log(ART.join('\n').replaceAll('.', ' ').replaceAll('X', '█'), '\ndocs/icon.png written')
