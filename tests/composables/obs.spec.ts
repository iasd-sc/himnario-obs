import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { flushPromises, mount } from '@vue/test-utils'
import OBSWebSocket from 'obs-websocket-js'
import SetupScene from '../../src/components/SetupScene.vue'
import { useObs } from '../../src/composables/obs'
import { useSettingsStore } from '../../src/store'

const names = ['himno_numero', 'himno_titulo', 'verso_numero', 'verso_contenido']
let studio = false
let program = 'Himnario'
let preview = 'Himnario'
let api: ReturnType<typeof useObs>
const call = vi.spyOn(OBSWebSocket.prototype, 'call')
const connectSocket = vi
  .spyOn(OBSWebSocket.prototype, 'connect')
  .mockResolvedValue(undefined as never)
vi.spyOn(OBSWebSocket.prototype, 'disconnect').mockResolvedValue()

afterEach(async () => {
  await api.disconnect()
  vi.useRealTimers()
})

beforeEach(async () => {
  useSettingsStore().onSearchHymnScene = 'Himnario'
  studio = false
  program = 'Himnario'
  preview = 'Himnario'
  call.mockReset()
  call.mockImplementation(async (request) => {
    if (request === 'GetSceneList')
      return {
        scenes: [{ sceneName: 'Himnario' }],
        currentProgramSceneName: program,
        currentPreviewSceneName: preview,
      } as never
    if (request === 'GetSceneItemList')
      return {
        sceneItems: names.map((sourceName, sceneItemId) => ({ sourceName, sceneItemId })),
      } as never
    if (request === 'GetStudioModeEnabled') return { studioModeEnabled: studio } as never
    if (request === 'GetCurrentProgramScene') return { currentProgramSceneName: program } as never
    if (request === 'GetCurrentPreviewScene') return { currentPreviewSceneName: preview } as never
    if (request === 'GetCurrentSceneTransitionCursor') return { transitionCursor: 1 } as never
    return {} as never
  })
  api = useObs()
  api.connected.value = false
  await api.connect()
  call.mockClear()
})

describe('Hymn output in normal and studio modes', () => {
  it.each([false, true])(
    'updates visible verses without transitioning or touching preview, auto-switch=%s',
    async (autoSwitch) => {
      studio = true
      preview = 'Cámara'
      useSettingsStore().onSearchSwitchToHymnScene = autoSwitch
      const original = call.getMockImplementation()!
      call.mockImplementation(async (request, data) => {
        if (request === 'GetSceneItemList') {
          return {
            sceneItems: names.map((sourceName, sceneItemId) => ({
              sourceName,
              sceneItemId,
              sceneItemEnabled: sourceName.startsWith('verso_'),
            })),
          } as never
        }
        return original(request, data)
      })
      await api.displayHymn(false, '2', 'Segundo verso')
      await api.displayHymn(false, '3', 'Tercer verso')
      expect(call).toHaveBeenCalledWith('SetInputSettings', {
        inputName: 'verso_contenido',
        inputSettings: { text: 'Tercer verso' },
      })
      expect(call).not.toHaveBeenCalledWith('SetSceneItemEnabled', expect.anything())
      expect(call).not.toHaveBeenCalledWith('SetCurrentProgramScene', expect.anything())
      expect(call).not.toHaveBeenCalledWith('SetCurrentPreviewScene', expect.anything())
      expect(call).not.toHaveBeenCalledWith('TriggerStudioModeTransition')
    },
  )

  it('retries a failed connection automatically', async () => {
    vi.useFakeTimers()
    await api.disconnect()
    connectSocket.mockRejectedValueOnce(new Error('OBS unavailable'))
    await api.connect()
    expect(api.connected.value).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(api.connected.value).toBe(true)
  })

  it('reconnects after the socket closes', async () => {
    vi.useFakeTimers()
    const socket = connectSocket.mock.contexts.at(-1) as OBSWebSocket
    socket.emit('ConnectionClosed', {
      name: 'OBSWebSocketError',
      code: 1006,
      message: 'Connection lost',
    })
    expect(api.connected.value).toBe(false)
    await vi.advanceTimersByTimeAsync(3000)
    expect(api.connected.value).toBe(true)
  })

  it('applies a new address while disconnected without waiting for the retry', async () => {
    vi.useFakeTimers()
    await api.disconnect()
    connectSocket.mockRejectedValueOnce(new Error('OBS unavailable'))
    await api.connect()
    useSettingsStore().obsWebsocketUrl = 'localhost:4456'
    await api.reconnect()
    expect(connectSocket).toHaveBeenLastCalledWith(
      'ws://localhost:4456',
      undefined,
      expect.anything(),
    )
    expect(api.connected.value).toBe(true)
    const attempts = connectSocket.mock.calls.length
    await vi.advanceTimersByTimeAsync(6000)
    expect(connectSocket).toHaveBeenCalledTimes(attempts)
  })

  it('updates title and verse visibility in normal mode without a transition', async () => {
    await api.displayHymn(true, '1', 'Título')
    await api.displayHymn(false, '1', 'Estrofa')
    const visibility = call.mock.calls.filter(([name]) => name === 'SetSceneItemEnabled')
    expect(
      visibility.map(([, data]) => (data as { sceneItemEnabled: boolean }).sceneItemEnabled),
    ).toEqual([true, true, false, false, false, false, true, true])
    expect(call).not.toHaveBeenCalledWith('SetCurrentProgramScene', expect.anything())
  })

  it('publishes title, verses, and return to title when the hymn is on air in studio mode', async () => {
    studio = true
    await api.displayHymn(true, '1', 'Título')
    await api.displayHymn(false, '1', 'Estrofa')
    await api.displayHymn(true, '1', 'Título')
    const publish = call.mock.calls.filter(([name]) => name === 'SetCurrentProgramScene')
    expect(publish).toEqual(Array(3).fill(['SetCurrentProgramScene', { sceneName: 'Himnario' }]))
    expect(call).not.toHaveBeenCalledWith('TriggerStudioModeTransition')
    expect(call).not.toHaveBeenCalledWith('SetCurrentPreviewScene', expect.anything())
  })

  it.each([false, true])(
    'prepares the hymn without replacing another program scene with studio=%s',
    async (mode) => {
      studio = mode
      program = 'Cámara'
      await api.displayHymn(true, '1', 'Título')
      expect(call).toHaveBeenCalledWith('SetInputSettings', expect.anything())
      expect(call).not.toHaveBeenCalledWith('SetCurrentProgramScene', expect.anything())
    },
  )

  it('changes visibility in the owning group for grouped text sources', async () => {
    const original = call.getMockImplementation()!
    call.mockImplementation(async (request, data) => {
      if (request === 'GetSceneItemList')
        return { sceneItems: [{ sourceName: 'Textos', isGroup: true }] } as never
      if (request === 'GetGroupSceneItemList')
        return {
          sceneItems: names.map((sourceName, sceneItemId) => ({ sourceName, sceneItemId })),
        } as never
      return original(request, data)
    })
    await api.displayHymn(false, '1', 'Estrofa')
    const visibility = call.mock.calls.filter(([name]) => name === 'SetSceneItemEnabled')
    expect(visibility).toHaveLength(4)
    for (const [, data] of visibility) expect(data).toMatchObject({ sceneName: 'Textos' })
  })

  it('restores an unrelated preview after OBS swaps scenes on transition', async () => {
    studio = true
    preview = 'Cámara'
    const original = call.getMockImplementation()!
    call.mockImplementation(async (request, data) => {
      if (request === 'SetCurrentProgramScene') preview = 'Himnario'
      return original(request, data)
    })
    await api.displayHymn(false, '1', 'Estrofa')
    expect(call).toHaveBeenCalledWith('SetCurrentProgramScene', { sceneName: 'Himnario' })
    expect(call).toHaveBeenCalledWith('SetCurrentPreviewScene', { sceneName: 'Cámara' })
  })

  it('does not overwrite a preview selected by the operator during transition', async () => {
    studio = true
    preview = 'Cámara'
    const original = call.getMockImplementation()!
    call.mockImplementation(async (request, data) => {
      if (request === 'SetCurrentProgramScene') preview = 'Biblia'
      return original(request, data)
    })
    await api.displayHymn(false, '1', 'Estrofa')
    expect(call).not.toHaveBeenCalledWith('SetCurrentPreviewScene', expect.anything())
  })

  it('waits for an active transition before publishing', async () => {
    studio = true
    let remaining = 2
    const original = call.getMockImplementation()!
    call.mockImplementation(async (request, data) => {
      if (request === 'GetCurrentSceneTransitionCursor' && remaining-- > 0)
        return { transitionCursor: 0.5 } as never
      return original(request, data)
    })
    await api.displayHymn(true, '1', 'Título')
    const publishIndex = call.mock.calls.findIndex(([name]) => name === 'SetCurrentProgramScene')
    expect(
      call.mock.calls
        .slice(0, publishIndex)
        .filter(([name]) => name === 'GetCurrentSceneTransitionCursor'),
    ).toHaveLength(3)
  })

  it.each([false, true])('honors explicit scene switching with studio=%s', async (mode) => {
    studio = mode
    program = 'Cámara'
    useSettingsStore().onSearchSwitchToHymnScene = true
    await api.displayHymn(true, '1', 'Título')
    expect(call).toHaveBeenCalledWith('SetCurrentProgramScene', { sceneName: 'Himnario' })
  })

  it('serializes rapid updates and writes all text before publishing', async () => {
    studio = true
    await Promise.all([
      api.displayHymn(true, '1', 'Título'),
      api.displayHymn(false, '2', 'Estrofa'),
    ])
    const requests = call.mock.calls
    const firstPublish = requests.findIndex(([name]) => name === 'SetCurrentProgramScene')
    const verseWrite = requests.findIndex(
      ([name, data]) =>
        name === 'SetInputSettings' && (data as { inputName: string }).inputName === 'verso_numero',
    )
    expect(firstPublish).toBeLessThan(verseWrite)
    expect(requests.filter(([name]) => name === 'SetCurrentProgramScene')).toHaveLength(2)
  })

  it('allows a subsequent update after a failed request', async () => {
    call.mockRejectedValueOnce(new Error('connection interrupted'))
    await expect(api.displayHymn(true, '1', 'Título')).rejects.toThrow('connection interrupted')
    await expect(api.displayHymn(false, '1', 'Estrofa')).resolves.toBeUndefined()
  })

  it('does nothing while disconnected', async () => {
    api.connected.value = false
    await api.displayHymn(true, '1', 'Título')
    expect(call).not.toHaveBeenCalled()
  })
})

describe('Text source compatibility', () => {
  it.each(['text_gdiplus_v3', 'text_gdiplus_v2', 'text_ft2_source_v2'])(
    'creates and validates %s',
    async (inputKind) => {
      const original = call.getMockImplementation()!
      call.mockImplementation(async (request, data) => {
        if (request === 'GetInputKindList')
          return { inputKinds: ['image_source', inputKind] } as never
        if (request === 'GetSceneItemList')
          return { sceneItems: names.map((sourceName) => ({ sourceName, inputKind })) } as never
        return original(request, data)
      })
      await api.createSource('himno_numero')
      expect(call).toHaveBeenCalledWith('CreateInput', {
        sceneName: 'Himnario',
        inputName: 'himno_numero',
        inputKind,
      })
      await api.getSceneItems('Himnario')
      const { useObsStore } = await import('../../src/store')
      expect(Object.values(useObsStore().sceneStatus.source).every(Boolean)).toBe(true)
    },
  )
  it.each([
    ['text_gdiplus_v3', { extents: true, extents_wrap: true, extents_cx: 1690, extents_cy: 886 }],
    ['text_ft2_source_v2', { custom_width: 1690, word_wrap: true }],
  ])('creates %s lyrics with a fixed font size and word wrapping', async (inputKind, textArea) => {
    call.mockImplementation(async (request) => {
      if (request === 'GetInputKindList') return { inputKinds: [inputKind] } as never
      if (request === 'GetVideoSettings') return { baseWidth: 1920, baseHeight: 1080 } as never
      if (request === 'GetInputDefaultSettings')
        return { defaultInputSettings: { font: { face: 'Default', size: 36 } } } as never
      if (request === 'CreateInput') return { sceneItemId: 10 } as never
      return {} as never
    })

    await api.createSource('verso_contenido')

    expect(call).toHaveBeenCalledWith('CreateInput', {
      sceneName: 'Himnario',
      inputName: 'verso_contenido',
      inputKind,
      inputSettings: { ...textArea, font: { face: 'Default', size: 59 } },
    })
    expect(call).toHaveBeenCalledWith('SetSceneItemTransform', {
      sceneName: 'Himnario',
      sceneItemId: 10,
      sceneItemTransform: { positionX: 115, positionY: 86, boundsType: 'OBS_BOUNDS_NONE' },
    })
  })

  it('finds reusable sources in other scenes, including groups', async () => {
    const inputKind = 'text_gdiplus_v3'
    call.mockImplementation(async (request, data) => {
      switch (request) {
        case 'GetSceneList':
          return { scenes: [{ sceneName: 'Himnario' }, { sceneName: 'Original' }] } as never
        case 'GetSceneItemList':
          return {
            sceneItems:
              (data as { sceneName: string }).sceneName === 'Original'
                ? [{ sourceName: 'Letras', isGroup: true }]
                : [],
          } as never
        case 'GetGroupList':
          return { groups: ['Letras'] } as never
        case 'GetGroupSceneItemList':
          return { sceneItems: names.map((sourceName) => ({ sourceName, inputKind })) } as never
        case 'GetInputList':
          return { inputs: names.map((inputName) => ({ inputName, inputKind })) } as never
        default:
          return {} as never
      }
    })

    const inventory = await api.inspectSceneSetup()
    expect(inventory.completeScenes).toEqual(['Original'])
    expect(inventory.sources).toContainEqual({
      name: 'verso_contenido',
      exists: true,
      compatible: true,
      scenes: ['Original'],
    })
    expect(useSettingsStore().onSearchHymnScene).toBe('Himnario')
    expect(call).not.toHaveBeenCalledWith('CreateInput', expect.anything())

    await api.addExistingSource('Himnario', 'verso_contenido')
    expect(call).toHaveBeenCalledWith('CreateSceneItem', {
      sceneName: 'Himnario',
      sourceName: 'verso_contenido',
    })
  })

  it('removes the new lyrics item if its positioning fails', async () => {
    call.mockImplementation(async (request) => {
      if (request === 'GetInputKindList') return { inputKinds: ['text_gdiplus_v3'] } as never
      if (request === 'GetVideoSettings') return { baseWidth: 1280, baseHeight: 720 } as never
      if (request === 'GetInputDefaultSettings') return { defaultInputSettings: {} } as never
      if (request === 'CreateInput') return { sceneItemId: 10 } as never
      if (request === 'SetSceneItemTransform') throw new Error('Transform failed')
      return {} as never
    })

    await expect(api.createSource('verso_contenido')).rejects.toThrow('Transform failed')
    expect(call).toHaveBeenCalledWith('RemoveSceneItem', { sceneName: 'Himnario', sceneItemId: 10 })
  })

  it.each([
    ['OBS_BOUNDS_SCALE_INNER', true, 'quita el ajuste en Límites'],
    ['OBS_BOUNDS_NONE', false, 'activa el salto de línea'],
    ['OBS_BOUNDS_NONE', true, ''],
  ])(
    'checks a complete scene with bounds=%s and wrapping=%s',
    async (boundsType, wraps, warning) => {
      const needsWrap = !wraps
      await api.disconnect()
      const inputKind = 'text_gdiplus_v3'
      const original = call.getMockImplementation()!
      call.mockImplementation(async (request, data) => {
        if (request === 'GetSceneItemList')
          return { sceneItems: [{ sourceName: 'Letras', isGroup: true }] } as never
        if (request === 'GetGroupSceneItemList')
          return {
            sceneItems: names.map((sourceName, sceneItemId) => ({
              sourceName,
              sceneItemId,
              inputKind,
            })),
          } as never
        if (request === 'GetGroupList') return { groups: ['Letras'] } as never
        if (request === 'GetVideoSettings') return { baseWidth: 1280, baseHeight: 720 } as never
        if (request === 'SetInputSettings') {
          wraps = true
          return {} as never
        }
        if (request === 'SetSceneItemTransform') {
          boundsType = 'OBS_BOUNDS_NONE'
          return {} as never
        }
        if (request === 'GetInputList')
          return { inputs: names.map((inputName) => ({ inputName, inputKind })) } as never
        if (request === 'GetInputSettings')
          return {
            inputKind,
            inputSettings: {
              extents: true,
              extents_wrap: wraps,
              extents_cx: 1690,
              extents_cy: 886,
            },
          } as never
        if (request === 'GetSceneItemTransform')
          return { sceneItemTransform: { boundsType } } as never
        return original(request, data)
      })
      const wrapper = mount(SetupScene)

      await api.connect()
      await flushPromises()

      expect(call).toHaveBeenCalledWith('GetSceneItemTransform', {
        sceneName: 'Letras',
        sceneItemId: 3,
      })
      const dialog = wrapper.find('[role="dialog"]')
      expect(dialog.exists()).toBe(Boolean(warning))
      if (warning) {
        expect(dialog.attributes('aria-label')).toBe('Configurar escena de himnos')
        expect(dialog.text()).toContain(warning)
        expect(dialog.text()).toContain('Usar esta escena')
        call.mockClear()
        await dialog
          .findAll('button')
          .find((button) => button.text() === 'Aplicar ajustes')!
          .trigger('click')
        await flushPromises()
        expect(dialog.text()).toContain('Ajustes de letra verificados')
        expect(dialog.text()).not.toContain(warning)
        const writes = call.mock.calls.filter(([name]) => name.startsWith('Set'))
        expect(writes).toEqual(
          needsWrap
            ? [
                [
                  'SetInputSettings',
                  {
                    inputName: 'verso_contenido',
                    overlay: true,
                    inputSettings: {
                      extents: true,
                      extents_wrap: true,
                      extents_cx: 1690,
                      extents_cy: 886,
                    },
                  },
                ],
              ]
            : [
                [
                  'SetSceneItemTransform',
                  {
                    sceneName: 'Letras',
                    sceneItemId: 3,
                    sceneItemTransform: { boundsType: 'OBS_BOUNDS_NONE' },
                  },
                ],
              ],
        )
      }
    },
  )

  it('rejects non-text sources with required names', async () => {
    call.mockResolvedValue({
      sceneItems: names.map((sourceName) => ({ sourceName, inputKind: 'image_source' })),
    } as never)
    await api.getSceneItems('Himnario')
    const { useObsStore } = await import('../../src/store')
    expect(Object.values(useObsStore().sceneStatus.source).some(Boolean)).toBe(false)
  })
  it('reports unavailable text support without creating an input', async () => {
    call.mockResolvedValue({ inputKinds: ['image_source'] } as never)
    await expect(api.createSource('himno_numero')).rejects.toThrow('compatible')
    expect(call.mock.calls.some(([request]) => request === 'CreateInput')).toBe(false)
  })
  it('propagates creation failures with the source name', async () => {
    call.mockImplementation(async (request) => {
      if (request === 'GetInputKindList') return { inputKinds: ['text_gdiplus_v3'] } as never
      throw new Error('Name already exists')
    })
    await expect(api.createSource('himno_numero')).rejects.toThrow('himno_numero')
  })
})
