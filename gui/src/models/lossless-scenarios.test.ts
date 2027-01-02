import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join as nodeJoin, relative as nodeRelative, resolve as nodeResolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { ProjectType } from '@/apis/project'
import { History } from '@/components/editor/common/history'
import { File, fromText, toConfig, toText, type Files } from './common/file'
import { cloudFileHelpers } from './common/cloud/file'
import { fromPortableLayout, toPortableLayout } from './common/portable-layout'
import { PathConflictError, fileEntries, getFile, resolveProjectPath } from './common/project-path'
import { xbpHelpers } from './common/xbp'
import { GameProject } from './game/project'
import { Sprite } from './game/sprite'
import { Costume } from './game/costume'
import { Animation, spxDefaultFps } from './game/animation'
import { Sound } from './game/sound'
import { Monitor } from './game/widget/monitor'
import { SpriteGen } from './game/gen/sprite-gen'
import { exportSpriteAssetFiles, asset2Sprite } from './game/common/asset'
import { GuidedLessonProject } from './guided-lesson/project'
import { PlaygroundLessonProject } from './playground-lesson/project'

const heroJsonRaw = `{
  "x": 5e0,
  "costumeIndex": 1,
  "costumes": [
    { "name": "A", "path": "art/a.png", "private": { "tag": "left" } },
    { "name": "B", "path": "art/a.png", "private": { "tag": "right" } }
  ],
  "otherEditor": { "mode": "custom" }
}
`

const stageJsonRaw = `{"zorder":["Hero"],"camera":{"on":"Hero"}}`
const metaJsonRaw = `{"type":"game"}`

function makeConcreteFiles(extra: Files = {}): { files: Files; readSpies: Record<string, ReturnType<typeof vi.fn>> } {
  const readSpies: Record<string, ReturnType<typeof vi.fn>> = {}
  const makeLazy = (name: string, content: string) => {
    const spy = vi.fn(async () => new TextEncoder().encode(content).buffer)
    readSpies[name] = spy
    return new File(name, spy)
  }

  const files: Files = {
    'builder-meta.json': fromText('builder-meta.json', metaJsonRaw),
    'main.spx': fromText('main.spx', '// stage script\r\n'),
    'Hero.spx': fromText('Hero.spx', 'onStart => {}\r\n'),
    'assets/index.json': fromText('index.json', stageJsonRaw),
    'assets/sprites/Hero/index.json': fromText('index.json', heroJsonRaw),
    'assets/sprites/Hero/art/a.png': makeLazy('a.png', 'HERO_PNG_BYTES'),
    'assets/sprites/Hero/README.md': makeLazy('README.md', 'hand-written notes'),
    'assets/sounds/Bell/A.MP3': makeLazy('A.MP3', 'UNRELATED_BELL_AUDIO'),
    ...extra
  }
  return { files, readSpies }
}

async function dumpBytes(files: Files): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {}
  for (const [path, file] of fileEntries(files)) {
    out[path] = new Uint8Array(await file.arrayBuffer())
  }
  return out
}

async function diffTree(before: Files, after: Files) {
  const b = await dumpBytes(before)
  const a = await dumpBytes(after)
  const added: string[] = []
  const removed: string[] = []
  const modified: string[] = []
  for (const path of Object.keys(a)) {
    if (!(path in b)) added.push(path)
    else if (b[path].length !== a[path].length || b[path].some((byte, idx) => byte !== a[path][idx])) {
      modified.push(path)
    }
  }
  for (const path of Object.keys(b)) {
    if (!(path in a)) removed.push(path)
  }
  return { added: added.sort(), removed: removed.sort(), modified: modified.sort() }
}

async function loadConcreteGame(extra: Files = {}) {
  const { files, readSpies } = makeConcreteFiles(extra)
  const serialized = await fromPortableLayout(files, ProjectType.Game)
  const project = new GameProject()
  await project.load(serialized)
  return { project, originalPortable: files, readSpies }
}

describe('Lossless editing scenarios (Issue #3935)', () => {
  it('no-op save produces a byte-identical portable tree with zero media reads', async () => {
    const { project, originalPortable, readSpies } = await loadConcreteGame()
    const exported = toPortableLayout(project.export())

    // Repeated export is reference-stable and reads zero media bytes.
    expect(project.export()).toBe(project.export())
    expect(readSpies['a.png']).not.toHaveBeenCalled()
    expect(readSpies['README.md']).not.toHaveBeenCalled()
    expect(readSpies['A.MP3']).not.toHaveBeenCalled()

    expect(await diffTree(originalPortable, exported)).toEqual({ added: [], removed: [], modified: [] })

    // XBP archive round-trip preserves exact relative paths and uncompressed bytes.
    const xbp = await xbpHelpers.save(project.export())
    const fromXbp = await xbpHelpers.load(xbp)
    expect(await diffTree(originalPortable, toPortableLayout(fromXbp))).toEqual({
      added: [],
      removed: [],
      modified: []
    })
    project.dispose()
  })

  it('moves Hero horizontally, preserves omitted y and extensions, and restores 5e0 on undo and manual revert', async () => {
    const { project, originalPortable } = await loadConcreteGame()
    const history = new History(project)
    const hero = project.sprites[0]
    const originalRuntimeId = hero.id

    await history.doAction({ name: { en: 'Move Hero', zh: '移动 Hero' } }, () => {
      hero.setX(8)
    })

    const afterEdit = toPortableLayout(project.export())
    expect(await diffTree(originalPortable, afterEdit)).toEqual({
      added: [],
      removed: [],
      modified: ['assets/sprites/Hero/index.json']
    })
    const parsedHero = (await toConfig(afterEdit['assets/sprites/Hero/index.json']!)) as Record<string, unknown>
    expect(parsedHero).toEqual({
      x: 8,
      costumeIndex: 1,
      costumes: [
        { name: 'A', path: 'art/a.png', private: { tag: 'left' } },
        { name: 'B', path: 'art/a.png', private: { tag: 'right' } }
      ],
      otherEditor: { mode: 'custom' }
    })
    expect('y' in parsedHero).toBe(false)
    expect('builder_id' in parsedHero).toBe(false)

    // Manual revert back to 5 also restores original bytes including 5e0.
    hero.setX(5)
    expect(await toText(toPortableLayout(project.export())['assets/sprites/Hero/index.json']!)).toBe(heroJsonRaw)
    hero.setX(8)

    // Saving does not invalidate undo; undo restores byte-identical tree and runtime editor ID.
    const saved = toPortableLayout(project.export())
    await history.undo()
    expect(await diffTree(originalPortable, toPortableLayout(project.export()))).toEqual({
      added: [],
      removed: [],
      modified: []
    })
    expect(await toText(toPortableLayout(project.export())['assets/sprites/Hero/index.json']!)).toContain('"x": 5e0')
    expect(project.sprites[0].id).toBe(originalRuntimeId)

    // Redo restores the edited result.
    await history.redo()
    expect(await diffTree(saved, toPortableLayout(project.export()))).toEqual({
      added: [],
      removed: [],
      modified: []
    })
    project.dispose()
  })

  it('changes only costume A orientation while preserving private tags and top-level extensions', async () => {
    const { project, originalPortable } = await loadConcreteGame()
    const hero = project.sprites[0]
    hero.allCostumes[0].setFaceRight(90)

    const exported = toPortableLayout(project.export())
    expect(await diffTree(originalPortable, exported)).toEqual({
      added: [],
      removed: [],
      modified: ['assets/sprites/Hero/index.json']
    })
    const parsed = (await toConfig(exported['assets/sprites/Hero/index.json']!)) as Record<string, unknown>
    expect(parsed).toEqual({
      x: 5,
      costumeIndex: 1,
      costumes: [
        { name: 'A', path: 'art/a.png', faceRight: 90, private: { tag: 'left' } },
        { name: 'B', path: 'art/a.png', private: { tag: 'right' } }
      ],
      otherEditor: { mode: 'custom' }
    })
    project.dispose()
  })

  it('renames B, moves it first, deletes A, keeps default & private data without builder_id, and isolates a new A', async () => {
    const { project } = await loadConcreteGame()
    const hero = project.sprites[0]
    const costumeA = hero.allCostumes[0]
    const costumeB = hero.allCostumes[1]
    expect(hero.defaultCostume).toBe(costumeB)

    costumeB.setName('B2')
    hero.moveCostume(1, 0)
    hero.removeCostume(costumeA.id)
    expect(hero.defaultCostume).toBe(costumeB)

    const afterDelete = toPortableLayout(project.export())
    // Shared image art/a.png survives because B2 still uses it.
    expect(await toText(afterDelete['assets/sprites/Hero/art/a.png']!)).toBe('HERO_PNG_BYTES')
    const cfg1 = (await toConfig(afterDelete['assets/sprites/Hero/index.json']!)) as Record<string, unknown>
    expect(cfg1).toEqual({
      x: 5,
      costumeIndex: 0,
      costumes: [{ name: 'B2', path: 'art/a.png', private: { tag: 'right' } }],
      otherEditor: { mode: 'custom' }
    })

    // Adding a brand-new costume named A must not inherit old A's private data.
    hero.addCostume(new Costume('A', fromText('fresh.png', 'FRESH_A')))
    const afterReAdd = toPortableLayout(project.export())
    const cfg2 = (await toConfig(afterReAdd['assets/sprites/Hero/index.json']!)) as {
      costumes: Array<Record<string, unknown>>
    }
    const newA = cfg2.costumes.find((c) => c.name === 'A')!
    expect(newA.private).toBeUndefined()
    expect(await toText(afterReAdd[resolveProjectPath('assets/sprites/Hero', newA.path as string)]!)).toBe('FRESH_A')
    expect(await toText(afterReAdd['assets/sprites/Hero/art/a.png']!)).toBe('HERO_PNG_BYTES')
    project.dispose()
  })

  it('replaces only A image without affecting B, and keeps two distinct files sharing one lazy File independent', async () => {
    const { project } = await loadConcreteGame()
    const hero = project.sprites[0]
    hero.allCostumes[0].setImg(fromText('a.png', 'NEW_A_BYTES'))

    const exported = toPortableLayout(project.export())
    const reopened = new GameProject()
    await reopened.load(await fromPortableLayout(exported, ProjectType.Game))

    const reopenedHero = reopened.sprites[0]
    expect(await toText(reopenedHero.allCostumes[0].img)).toBe('NEW_A_BYTES')
    expect(await toText(reopenedHero.allCostumes[1].img)).toBe('HERO_PNG_BYTES')
    expect(await toText(exported['assets/sprites/Hero/art/a.png']!)).toBe('HERO_PNG_BYTES')
    const cfg = (await toConfig(exported['assets/sprites/Hero/index.json']!)) as {
      costumes: Array<{ name: string; path: string }>
    }
    expect(cfg.costumes[1].path).toBe('art/a.png')
    expect(cfg.costumes[0].path).not.toBe('art/a.png')

    // Two distinct paths loaded with the exact same lazy File object remain independently editable.
    const sameLazy = fromText('same.png', 'IDENTICAL_BYTES')
    const distinctFiles: Files = {
      'builder-meta.json': fromText('builder-meta.json', metaJsonRaw),
      'assets/index.json': fromText('index.json', stageJsonRaw),
      'assets/sprites/Hero/index.json': fromText(
        'index.json',
        JSON.stringify({
          costumes: [
            { name: 'C1', path: 'c1.png' },
            { name: 'C2', path: 'c2.png' }
          ]
        })
      ),
      'assets/sprites/Hero/c1.png': sameLazy,
      'assets/sprites/Hero/c2.png': sameLazy
    }
    const p2 = new GameProject()
    await p2.load(await fromPortableLayout(distinctFiles, ProjectType.Game))
    p2.sprites[0].allCostumes[0].setImg(fromText('c1.png', 'EDITED_C1'))
    const exp2 = toPortableLayout(p2.export())
    expect(await toText(exp2['assets/sprites/Hero/c1.png']!)).toBe('EDITED_C1')
    expect(await toText(exp2['assets/sprites/Hero/c2.png']!)).toBe('IDENTICAL_BYTES')
    project.dispose()
    reopened.dispose()
    p2.dispose()
  })

  it('adds sound Bell with preferred filename A.MP3 preserving unrelated audio, and fails safely on blocked required paths', async () => {
    const { project } = await loadConcreteGame({
      'assets/sprites/BlockedCfg/index.json/sub.txt': fromText('sub.txt', 'dir-blocks-index-json'),
      'BlockedScript.spx': fromText('BlockedScript.spx', 'unrelated-script-blocker'),
      'assets/sprites/FileAsDir': fromText('FileAsDir', 'file-blocks-dir'),
      'DirAsScript.spx/note.txt': fromText('note.txt', 'dir-blocks-file')
    })
    const history = new History(project)
    const hero = project.sprites[0]

    // Adding sound Bell prefers A.MP3, sees unclaimed Bell/A.MP3, allocates A-2.MP3.
    const bell = new Sound('Bell', fromText('A.MP3', 'NEW_BELL_AUDIO'))
    project.addSound(bell)
    const exported = toPortableLayout(project.export())
    expect(await toText(exported['assets/sounds/Bell/A.MP3']!)).toBe('UNRELATED_BELL_AUDIO')
    expect(await toText(exported['assets/sounds/Bell/A-2.MP3']!)).toBe('NEW_BELL_AUDIO')
    expect(await toConfig(exported['assets/sounds/Bell/index.json']!)).toMatchObject({ path: 'A-2.MP3' })

    // Record one edit + undo so we have a redo entry to verify redo isn't broken by failed validated moves.
    await history.doAction({ name: { en: 'Move', zh: '移动' } }, () => hero.setX(12))
    await history.undo()
    expect(history.getRedoAction()).not.toBeNull()

    const snapshotBeforeFail = toPortableLayout(project.export())

    for (const blockedName of ['BlockedCfg', 'BlockedScript', 'FileAsDir', 'DirAsScript']) {
      await expect(
        history.doAction(
          { name: { en: 'Rename Hero', zh: '重命名' } },
          () => hero.setName(blockedName),
          () =>
            project.assertRequiredPathsAvailable(
              [`assets/sprites/${blockedName}/index.json`, `${blockedName}.spx`],
              hero
            )
        )
      ).rejects.toThrow(PathConflictError)
      // Hero, references, redo history, and exported files stay completely usable and unchanged.
      expect(project.sprites[0].name).toBe('Hero')
      expect(project.cameraFollowSprite?.name).toBe('Hero')
      expect(history.getRedoAction()).not.toBeNull()
      expect(await diffTree(snapshotBeforeFail, toPortableLayout(project.export()))).toEqual({
        added: [],
        removed: [],
        modified: []
      })
    }
    project.dispose()
  })

  it('renames Hero to Fox with shared Backdrop, Monitor, and unrelated destination image', async () => {
    const stageWithBackdropAndMonitor = JSON.stringify({
      backdrops: [{ name: 'Sky', path: 'sprites/Hero/art/a.png' }],
      zorder: [
        'Hero',
        { type: 'monitor', name: 'HP', target: 'Hero', val: 'hp', mode: 1, x: 0, y: 0, visible: true, label: 'HP' }
      ],
      camera: { on: 'Hero' }
    })
    const { project } = await loadConcreteGame({
      'assets/index.json': fromText('index.json', stageWithBackdropAndMonitor),
      'assets/sprites/Fox/art/a.png': fromText('a.png', 'UNRELATED_FOX_PNG')
    })

    const hero = project.sprites[0]
    hero.setName('Fox')

    const exported = toPortableLayout(project.export())
    // Unclaimed files stay intact at their original paths.
    expect(await toText(exported['assets/sprites/Hero/README.md']!)).toBe('hand-written notes')
    expect(await toText(exported['assets/sprites/Fox/art/a.png']!)).toBe('UNRELATED_FOX_PNG')
    // Hero's old config, script, and moved image are gone from Hero/.
    expect(getFile(exported, 'assets/sprites/Hero/index.json')).toBeNull()
    expect(getFile(exported, 'Hero.spx')).toBeNull()
    expect(getFile(exported, 'assets/sprites/Hero/art/a.png')).toBeNull()
    // Hero's script moved intact; shared image moved to art/a-2.png.
    expect(await toText(exported['Fox.spx']!)).toBe('onStart => {}\r\n')
    expect(await toText(exported['assets/sprites/Fox/art/a-2.png']!)).toBe('HERO_PNG_BYTES')

    // Reopen and verify every reference resolves to the intended bytes and target.
    const reopened = new GameProject()
    await reopened.load(await fromPortableLayout(exported, ProjectType.Game))
    expect(reopened.sprites.map((s) => s.name)).toEqual(['Fox'])
    expect(reopened.cameraFollowSprite?.name).toBe('Fox')
    expect((reopened.stage.widgets[0] as Monitor).target).toBe('Fox')
    expect(await toText(reopened.stage.backdrops[0].img)).toBe('HERO_PNG_BYTES')
    expect(await toText(reopened.sprites[0].allCostumes[0].img)).toBe('HERO_PNG_BYTES')
    expect(await toText(reopened.sprites[0].allCostumes[1].img)).toBe('HERO_PNG_BYTES')
    const foxCfg = (await toConfig(exported['assets/sprites/Fox/index.json']!)) as {
      costumes: Array<{ name: string; path: string; private: { tag: string } }>
      otherEditor: { mode: string }
    }
    expect(foxCfg.costumes.map((c) => c.path)).toEqual(['art/a-2.png', 'art/a-2.png'])
    expect(foxCfg.costumes.map((c) => c.private.tag)).toEqual(['left', 'right'])
    expect(foxCfg.otherEditor).toEqual({ mode: 'custom' })
    project.dispose()
    reopened.dispose()
  })

  it('duplicates Hero preserving intra-copy sharing and isolation, and exports clean asset library bundles', async () => {
    const { project } = await loadConcreteGame()
    const sound = new Sound('Pop', fromText('pop.wav', 'POP_AUDIO'))
    project.addSound(sound)
    const hero = project.sprites[0]
    hero.setAssetMetadata({ id: 'lib-1', displayName: 'HeroAsset' })
    const walk = new Animation('walk')
    walk.setFrameRange(hero.allCostumes[0].id, hero.allCostumes[1].id)
    walk.setSound(sound.id)
    hero.addAnimation(walk, true)

    // 1. In-project duplicate
    const copy = hero.clone(false)
    copy.setName('Hero2')
    project.addSprite(copy)

    const exp1 = toPortableLayout(project.export())
    const hero2Cfg = (await toConfig(exp1['assets/sprites/Hero2/index.json']!)) as {
      costumes: Array<{ path: string; private: { tag: string } }>
      otherEditor: { mode: string }
    }
    // Intra-copy sharing preserved: both costumes point to one file inside Hero2/.
    expect(hero2Cfg.costumes[0].path).toBe('art/a.png')
    expect(hero2Cfg.costumes[1].path).toBe('art/a.png')
    expect(await toText(exp1['assets/sprites/Hero2/art/a.png']!)).toBe('HERO_PNG_BYTES')
    expect(hero2Cfg.otherEditor).toEqual({ mode: 'custom' })

    // Editing copy's A image does not affect original Hero or copy's B.
    copy.allCostumes[0].setImg(fromText('a.png', 'COPY_NEW_A'))
    const exp2 = toPortableLayout(project.export())
    expect(await toText(exp2['assets/sprites/Hero/art/a.png']!)).toBe('HERO_PNG_BYTES')
    expect(await toText(exp2['assets/sprites/Hero2/art/a.png']!)).toBe('HERO_PNG_BYTES')
    expect(await toText(exp2['assets/sprites/Hero2/art/a-2.png']!)).toBe('COPY_NEW_A')

    // 2. Asset library export boundary: includes images (shared once), excludes README, IDs, metadata, code, sound refs.
    const libFiles = exportSpriteAssetFiles(hero)
    expect(Object.keys(libFiles).sort()).toEqual(['assets/sprites/Hero/art/a.png', 'assets/sprites/Hero/index.json'])
    const libCfg = (await toConfig(libFiles['assets/sprites/Hero/index.json']!)) as Record<string, unknown>
    expect(libCfg.builder_id).toBeUndefined()
    expect(libCfg.builder_assetMetadata).toBeUndefined()
    expect((libCfg.fAnimations as Record<string, Record<string, unknown>>).walk.onStart).toBeUndefined()

    // Importing into another project that happens to have a sound named "Pop" does NOT bind by name.
    cloudFileHelpers.setConfig({ baseUrl: 'https://usercontent.example', bucket: 'test' })
    const other = new GameProject()
    other.addSound(new Sound('Pop', fromText('other.wav', 'OTHER_POP')))
    const importedSprite = await asset2Sprite({
      id: 'asset-2',
      owner: 'alice',
      displayName: 'Hero',
      type: 'sprite',
      category: 'character',
      files: Object.fromEntries(
        await Promise.all(
          fileEntries(libFiles).map(async ([p, f]) => {
            const bytes = new Uint8Array(await f.arrayBuffer())
            return [p, `data:application/octet-stream;base64,${btoa(String.fromCharCode(...bytes))}`]
          })
        )
      ),
      filesHash: 'h',
      visibility: 'public',
      createdAt: '',
      updatedAt: ''
    } as never)
    other.addSprite(importedSprite)
    expect(importedSprite.animations[0].sound).toBeNull()

    // 3. Future opt-in bundle with script & referenced sounds works through the exact same planner.
    const richBundle = exportSpriteAssetFiles(hero, {
      includeCode: true,
      includeReferencedSounds: true,
      projectSounds: project.sounds
    })
    expect(Object.keys(richBundle).sort()).toEqual([
      'Hero.spx',
      'assets/sounds/Pop/index.json',
      'assets/sounds/Pop/pop.wav',
      'assets/sprites/Hero/art/a.png',
      'assets/sprites/Hero/index.json'
    ])
    project.dispose()
    other.dispose()
  })

  it('preserves overlapping & reverse animation ranges, integer FPS, interleaved zorder, editor order, and legacy pivot', async () => {
    const imgFile = fromText('sheet.png', 'SHEET')
    const inputFiles: Files = {
      'builder-meta.json': fromText('builder-meta.json', metaJsonRaw),
      'assets/index.json': fromText(
        'index.json',
        JSON.stringify({
          zorder: [
            'Hero',
            {
              type: 'monitor',
              name: 'M1',
              target: 'Hero',
              val: 'getVar:hp',
              mode: 1,
              x: 0,
              y: 0,
              visible: true,
              label: 'HP'
            },
            'Enemy',
            {
              type: 'monitor',
              name: 'M2',
              target: '',
              val: 'score',
              mode: 1,
              x: 10,
              y: 0,
              visible: true,
              label: 'Score'
            }
          ]
        })
      ),
      'assets/sounds/S1/index.json': fromText('index.json', JSON.stringify({ path: 's1.wav' })),
      'assets/sounds/S1/s1.wav': fromText('s1.wav', 'S1'),
      'assets/sounds/S2/index.json': fromText('index.json', JSON.stringify({ path: 's2.wav' })),
      'assets/sounds/S2/s2.wav': fromText('s2.wav', 'S2'),
      'assets/sprites/Hero/index.json': fromText(
        'index.json',
        JSON.stringify({
          pivot: { x: 10, y: 5 },
          costumes: [
            { name: 'f1', path: 'sheet.png', x: 0, y: 0 },
            { name: 'f2', path: 'sheet.png', x: 2, y: 2 },
            { name: 'f3', path: 'sheet.png', x: 4, y: 4 },
            { name: 'f4', path: 'sheet.png', x: 6, y: 6 }
          ],
          fAnimations: {
            walk: { frameFrom: 'f1', frameTo: 'f3', onStart: { play: 'S1', extra: 1 }, onPlay: { play: 'S2' } },
            step: { frameFrom: 'f2', frameTo: 'f4', frameFps: 49 },
            rewind: { frameFrom: 'f4', frameTo: 'f2', frameFps: 0 }
          },
          animBindings: { turn: 'walk', customState: 'rewind' }
        })
      ),
      'assets/sprites/Hero/sheet.png': imgFile,
      'assets/sprites/Enemy/index.json': fromText(
        'index.json',
        JSON.stringify({ costumes: [{ name: 'idle', path: 'e.png' }] })
      ),
      'assets/sprites/Enemy/e.png': fromText('e.png', 'ENEMY')
    }

    const project = new GameProject()
    await project.load(await fromPortableLayout(inputFiles, ProjectType.Game))
    const hero = project.sprites.find((s) => s.name === 'Hero')!
    const walk = hero.animations.find((a) => a.name === 'walk')!
    const step = hero.animations.find((a) => a.name === 'step')!
    const rewind = hero.animations.find((a) => a.name === 'rewind')!

    // Overlapping & reverse ranges reference the exact same Costume instances.
    expect(walk.costumes.map((c) => c.name)).toEqual(['f1', 'f2', 'f3'])
    expect(step.costumes.map((c) => c.name)).toEqual(['f2', 'f3', 'f4'])
    expect(rewind.costumes.map((c) => c.name)).toEqual(['f4', 'f3', 'f2'])
    expect(walk.costumes[1]).toBe(step.costumes[0])
    expect(walk.costumes[2]).toBe(rewind.costumes[1])

    // FPS defaults & boundary safety: omitted/0 -> 25 FPS; confirming 49 FPS stays 49; 0.31s on 2 frames -> 7 FPS.
    expect(walk.frameFps).toBe(spxDefaultFps)
    expect(rewind.frameFps).toBe(spxDefaultFps)
    expect(step.frameFps).toBe(49)
    step.setDuration(step.costumes.length / 49)
    expect(step.frameFps).toBe(49)

    // Deleting a frame in use is refused.
    expect(() => hero.removeCostume(hero.allCostumes[1].id)).toThrow('used by animation')

    // Legacy sprite-level pivot: changing only faceRight preserves raw.pivot without double-applying.
    hero.allCostumes[0].setFaceRight(90)
    const expFaceOnly = toPortableLayout(project.export())
    const cfgFaceOnly = (await toConfig(expFaceOnly['assets/sprites/Hero/index.json']!)) as Record<string, unknown>
    expect(cfgFaceOnly.pivot).toEqual({ x: 10, y: 5 })
    expect((cfgFaceOnly.costumes as Array<{ x: number }>)[0].x).toBe(0)

    // Bulk pivot shift applies ONCE per shared costume and materializes legacy pivot cleanly.
    const f2PivotBefore = { ...hero.allCostumes[1].pivot }
    hero.applyCostumesPivotChange({ x: 3, y: 4 })
    expect(hero.allCostumes[1].pivot).toEqual({ x: f2PivotBefore.x + 3, y: f2PivotBefore.y + 4 })
    const cfgAfterPivot = (await toConfig(
      toPortableLayout(project.export())['assets/sprites/Hero/index.json']!
    )) as Record<string, unknown>
    expect(cfgAfterPivot.pivot).toBeUndefined()

    // Renaming sounds updates onStart.play and onPlay.play independently while preserving extra keys.
    project.sounds.find((s) => s.name === 'S1')!.setName('S1_renamed')
    project.sounds.find((s) => s.name === 'S2')!.setName('S2_renamed')
    const cfgSoundRename = (await toConfig(toPortableLayout(project.export())['assets/sprites/Hero/index.json']!)) as {
      fAnimations: Record<string, Record<string, unknown>>
      animBindings: Record<string, string>
    }
    expect(cfgSoundRename.fAnimations.walk.onStart).toEqual({ play: 'S1_renamed', extra: 1 })
    expect(cfgSoundRename.fAnimations.walk.onPlay).toEqual({ play: 'S2_renamed' })
    expect(cfgSoundRename.animBindings).toEqual({ turn: 'walk', customState: 'rewind' })

    // Deleting walk with removeUnusedFrames deletes f1 only, retaining f2 & f3 used by step/rewind.
    hero.removeAnimation(walk.id, { removeUnusedFrames: true })
    expect(hero.allCostumes.map((c) => c.name)).toEqual(['f2', 'f3', 'f4'])

    // Interleaved zorder: sprite-only reorder keeps widgets M1, M2 in slots 1 and 3!
    project.upSpriteZorder(hero.id)
    const stageCfg = (await toConfig(toPortableLayout(project.export())['assets/index.json']!)) as {
      zorder: Array<string | { name: string; val: string }>
    }
    expect(stageCfg.zorder.map((e) => (typeof e === 'string' ? e : e.name))).toEqual(['Enemy', 'M1', 'Hero', 'M2'])
    // Legacy monitor val prefix preserved when untouched!
    expect((stageCfg.zorder[1] as { val: string }).val).toBe('getVar:hp')

    // Absent Hero.spx stayed absent!
    expect(getFile(toPortableLayout(project.export()), 'Hero.spx')).toBeNull()

    // Reordering sprite list persists builder_spriteOrder without altering zorder.
    project.moveSprite(0, 1)
    const reopened = new GameProject()
    await reopened.load(await fromPortableLayout(toPortableLayout(project.export()), ProjectType.Game))
    expect(reopened.sprites.map((s) => s.name)).toEqual(project.sprites.map((s) => s.name))
    expect(reopened.zorder.map((id) => reopened.sprites.find((s) => s.id === id)!.name)).toEqual(['Enemy', 'Hero'])
    project.dispose()
    reopened.dispose()
  })

  it('keeps playable projection separate from lossless save, preserves detached composition & metadata-only undo', async () => {
    const { project, originalPortable } = await loadConcreteGame({
      'helpers.spx': fromText('helpers.spx', 'func helper() {}\n'),
      'assets/data/levels.txt': fromText('levels.txt', 'level1')
    })

    // Add an unfinished sprite generation draft.
    const gen = new SpriteGen(project, { settings: { name: 'DraftHero' } })
    project.addSpriteGen(gen)

    const savedFiles = project.export().files
    const playableFiles = project.exportGame().files

    // Ordinary save includes generation drafts and omits legacy runtime defaults.
    expect(Object.keys(savedFiles).some((p) => p.startsWith('assets/sprite-gens/'))).toBe(true)
    const savedStage = (await toConfig(savedFiles['assets/index.json']!)) as Record<string, unknown>
    expect(savedStage.fontPreferences).toBeUndefined()
    expect(savedStage.run).toBeUndefined()

    // Playable snapshot excludes generation drafts, keeps extra scripts/data, and projects legacy defaults.
    expect(Object.keys(playableFiles).some((p) => p.startsWith('assets/sprite-gens/'))).toBe(false)
    expect(await toText(playableFiles['helpers.spx']!)).toBe('func helper() {}\n')
    expect(await toText(playableFiles['assets/data/levels.txt']!)).toBe('level1')
    const playableStage = (await toConfig(playableFiles['assets/index.json']!)) as Record<string, unknown>
    expect(playableStage.fontPreferences).toEqual(['basic-chinese', 'default'])
    expect(playableStage.run).toEqual({ width: 480, height: 360 })
    expect(playableFiles['assets/fonts/basic-chinese/index.json']).toBeDefined()

    // Generating playable snapshot did NOT mutate the lossless saved state!
    project.removeSpriteGen(gen.id)
    expect(await diffTree(originalPortable, toPortableLayout(project.export()))).toEqual({
      added: [],
      removed: [],
      modified: []
    })

    // Lazy snapshot isolation: reading a snapshot captured before edits never observes later edits.
    const snapBefore = project.export()
    const hero = project.sprites[0]
    hero.setX(999)
    hero.setCode('modified')
    expect(await toText(snapBefore.files['assets/sprites/Hero/index.json']!)).toBe(heroJsonRaw)
    expect(await toText(snapBefore.files['Hero.spx']!)).toBe('onStart => {}\r\n')

    // Metadata-only edit + undo preserves files reference AND live sprite instance identity.
    const history = new History(project)
    const filesBeforeMeta = project.export().files
    await history.doAction({ name: { en: 'Rename title', zh: '改标题' } }, () => {
      project.setDisplayName('New Title')
    })
    expect(project.export().files).toBe(filesBeforeMeta)
    await history.undo()
    expect(project.sprites[0]).toBe(hero)
    expect(project.export().files).toBe(filesBeforeMeta)

    // Detached construction + addSprite keeps exact same instance for autoFit().
    const detached = Sprite.create('Buddy')
    const cFile = new File('buddy.png', async () => new Uint8Array([1]).buffer, {
      type: 'image/png',
      meta: { imgSize: { width: 100, height: 100 } }
    })
    detached.addCostume(new Costume('idle', cFile))
    project.addSprite(detached)
    await detached.autoFit()
    expect(project.sprites.includes(detached)).toBe(true)
    expect(detached.x).toBe(0)
    project.dispose()
  })

  it('round-trips Guided Lesson and Playground Lesson losslessly, including moving embedded project.root safely', async () => {
    // 1. Guided Lesson
    const guidedInput: Files = {
      'builder-meta.json': fromText('builder-meta.json', '{"type":"guided-lesson","custom":1}'),
      'index.json': fromText('index.json', '{"entrypoint":"/start","extra":"keep"}'),
      'prompt.md': fromText('prompt.md', '# Guide\r\n'),
      'notes/todo.txt': fromText('todo.txt', 'outer note')
    }
    const guided = new GuidedLessonProject()
    await guided.load(await fromPortableLayout(guidedInput, ProjectType.GuidedLesson))
    expect(await diffTree(guidedInput, toPortableLayout(guided.export()))).toEqual({
      added: [],
      removed: [],
      modified: []
    })
    guided.setEntrypoint('/next')
    const guidedAfter = toPortableLayout(guided.export())
    expect(await diffTree(guidedInput, guidedAfter)).toEqual({
      added: [],
      removed: [],
      modified: ['index.json']
    })
    expect(await toConfig(guidedAfter['index.json']!)).toEqual({ entrypoint: '/next', extra: 'keep' })
    guided.dispose()

    // 2. Playground Lesson with independent roots, untouched video, and moving project.root
    const videoSpy = vi.fn(async () => new TextEncoder().encode('BIG_VIDEO_BYTES').buffer)
    const pgInput: Files = {
      'builder-meta.json': fromText('builder-meta.json', '{"type":"playground-lesson","lessonExt":true}'),
      'index.json': fromText(
        'index.json',
        JSON.stringify({
          project: { type: 'spx', root: 'exercise' },
          inEditorPath: '/sprites',
          copilotContext: 'guide',
          extraLessonField: 7
        })
      ),
      'main_lesson.gox': fromText('main_lesson.gox', 'playVideo "intro"\r\n'),
      'sibling.md': fromText('sibling.md', 'outer sibling'),
      'blocked-root': fromText('blocked-root', 'cannot move here'),
      'assets/videos/intro/index.json': fromText('index.json', '{"path":"clips/start.mp4","ext":true}'),
      'assets/videos/intro/clips/start.mp4': new File('start.mp4', videoSpy),
      'exercise/builder-meta.json': fromText('builder-meta.json', '{"type":"game","gameExt":2}'),
      'exercise/main.spx': fromText('main.spx', '// embedded'),
      'exercise/assets/index.json': fromText('index.json', stageJsonRaw),
      'exercise/assets/sprites/Hero/index.json': fromText('index.json', heroJsonRaw),
      'exercise/assets/sprites/Hero/art/a.png': fromText('a.png', 'HERO_PNG_BYTES'),
      'exercise/assets/sprites/Hero/README.md': fromText('README.md', 'embedded notes')
    }

    const pg = new PlaygroundLessonProject()
    await pg.load(await fromPortableLayout(pgInput, ProjectType.PlaygroundLesson))

    // Byte-identical no-op save with zero video reads!
    const pgExported = toPortableLayout(pg.export())
    expect(videoSpy).not.toHaveBeenCalled()
    expect(pgExported['assets/videos/intro/clips/start.mp4']).toBe(pgInput['assets/videos/intro/clips/start.mp4'])

    // Failed root move into an existing file fails safely.
    expect(() => pg.setConfig({ project: { type: 'spx', root: 'blocked-root' } })).toThrow(PathConflictError)
    expect(pg.config.project.root).toBe('exercise')

    // Valid root move carries embedded game + its supporting files and leaves sibling files alone.
    pg.setConfig({ project: { type: 'spx', root: 'starter' } })
    const moved = toPortableLayout(pg.export())
    expect(videoSpy).not.toHaveBeenCalled()
    expect(await toText(moved['sibling.md']!)).toBe('outer sibling')
    expect(await toText(moved['starter/builder-meta.json']!)).toBe('{"type":"game","gameExt":2}')
    expect(await toText(moved['starter/assets/sprites/Hero/README.md']!)).toBe('embedded notes')
    expect(await toText(moved['starter/assets/sprites/Hero/index.json']!)).toBe(heroJsonRaw)
    expect(getFile(moved, 'exercise/builder-meta.json')).toBeNull()
    expect(getFile(moved, 'exercise/assets/sprites/Hero/README.md')).toBeNull()
    // Now verify complete byte-level equality of no-op export (which reads video bytes to compare).
    expect(await diffTree(pgInput, pgExported)).toEqual({
      added: [],
      removed: [],
      modified: []
    })
    pg.dispose()
  })

  it('round-trips the real repository example game fixture losslessly across no-op, edit, and undo', async () => {
    const fixtureRoot = nodeResolve(process.cwd(), '../docs/develop/tutorial-v2/example-tutorial-course/project')
    const inputFiles: Files = {
      'builder-meta.json': fromText('builder-meta.json', '{"type":"game"}')
    }
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const abs = nodeJoin(dir, entry)
        if (statSync(abs).isDirectory()) walk(abs)
        else {
          const rel = nodeRelative(fixtureRoot, abs).split('\\').join('/')
          const buf = readFileSync(abs)
          inputFiles[rel] = new File(entry, async () =>
            buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
          )
        }
      }
    }
    walk(fixtureRoot)

    const project = new GameProject()
    await project.load(await fromPortableLayout(inputFiles, ProjectType.Game))
    const history = new History(project)

    // No-op save is byte-identical across every file in the real game fixture.
    expect(await diffTree(inputFiles, toPortableLayout(project.export()))).toEqual({
      added: [],
      removed: [],
      modified: []
    })

    // Editing one sprite coordinate modifies ONLY that sprite's index.json.
    const sprite = project.sprites[0]
    const origX = sprite.x
    await history.doAction({ name: { en: 'Move sprite', zh: '移动精灵' } }, () => {
      sprite.setX(origX + 17)
    })
    expect(await diffTree(inputFiles, toPortableLayout(project.export()))).toEqual({
      added: [],
      removed: [],
      modified: [`assets/sprites/${sprite.name}/index.json`]
    })

    // Undo restores every file byte-identically.
    await history.undo()
    expect(await diffTree(inputFiles, toPortableLayout(project.export()))).toEqual({
      added: [],
      removed: [],
      modified: []
    })
    project.dispose()
  })
})
