import {songTextIdentity, songTitleIdentity, type SongQuery} from './songIdentity'

const hanTitle = /^[\u3400-\u9fff]{3,12}$/u
const queryKey = (query: SongQuery) => `${songTitleIdentity(query.title)}|${songTextIdentity(query.artist)}`

/**
 * Recall-only spelling variants for lyric search.
 *
 * Uploaders and catalogues do not always agree on a title: a video says
 * 《敕勒川》 while providers list the same recording by 吴梦雪 as 《敕勒歌》.
 * Searching the beginning of a multi-character Chinese title together with
 * its known singer ("敕勒 吴梦雪") gives search engines a chance to return
 * those differently-spelled titles without guessing a replacement title.
 *
 * These are NEVER acceptance candidates: chooseAutomaticLyrics still requires
 * an exact title, or a near title with the same artist and recording length.
 * Only the first, resolved song orientation is broadened, and at most one
 * variant is produced, so an ambiguous caption cannot fan out into many
 * unrelated searches.
 */
export function lyricQueryAliases(queries: SongQuery[]): SongQuery[] {
  // More than one orientation means the caption itself is ambiguous (for
  // example "谭维维 - 小幸运" without a separate artist field). Truncating a
  // performer name there would manufacture unrelated title searches; keep the
  // existing bounded orientation walk for those cases.
  if (queries.length !== 1) return []
  const first = queries[0]
  if (!first) return []
  const title = first.title.trim()
  const artist = first.artist.trim()
  if (!artist || !hanTitle.test(title)) return []
  const stem = [...title].slice(0, -1).join('')
  // A two-character stem is the minimum useful prefix. The known singer is
  // always included; dropping both title and artist would be an artist-wide
  // catalogue crawl rather than a lyric lookup.
  if ([...stem].length < 2 || stem === title) return []
  const alias = {title: stem, artist}
  const known = new Set(queries.map(queryKey))
  return known.has(queryKey(alias)) ? [] : [alias]
}
