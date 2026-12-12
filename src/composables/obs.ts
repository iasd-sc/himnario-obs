import obsWebSocket, { EventSubscription } from 'obs-websocket-js'
import { type Ref, ref } from 'vue'
import { defaultValues, useObsStore, useSettingsStore } from '../store.ts'

import { receiveObsTheme, clearObsTheme } from '../theme'

const obs = new obsWebSocket()
obs.on('CustomEvent', receiveObsTheme)
obs.on('ConnectionClosed', () => {
  connected.value = false
  clearObsTheme()
  scheduleRetry()
})

const connected: Ref<boolean> = ref(false)
const connecting = ref(false)
let retryTimer: ReturnType<typeof setTimeout> | undefined
let retryConnect: (() => Promise<void>) | undefined
let pendingConnection: Promise<void> | undefined
let restarting = false

function scheduleRetry() {
  if (retryTimer || !retryConnect || restarting) return
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    void retryConnect?.()
  }, 3000)
}

function clearRetry() {
  clearTimeout(retryTimer)
  retryTimer = undefined
}

export function isTextInput(kind: unknown): boolean {
  return typeof kind === 'string' && /^text_(gdiplus|ft2_source)(?:_v\d+)?$/.test(kind)
}

const hymnSources = {
  himnoNumero: 'himno_numero',
  himnoTitulo: 'himno_titulo',
  versoNumero: 'verso_numero',
  versoContenido: 'verso_contenido',
} as const

type HymnSource = (typeof hymnSources)[keyof typeof hymnSources]

export function useObs() {
  const store = useSettingsStore()
  const obsStore = useObsStore()
  const sceneStatus = obsStore.sceneStatus
  let displayQueue: Promise<void> = Promise.resolve()

  // Serialize complete frames so rapid manual/automatic advances cannot mix
  // a title's visibility with a later verse's text.
  function displayHymn(title: boolean, number: string, text: string) {
    const sceneName = store.onSearchHymnScene
    const switchToScene = store.onSearchSwitchToHymnScene
    const update = displayQueue.then(async () => {
      if (!connected.value || !sceneName) return
      await getSceneItems(sceneName)
      let visibilityChanged = false
      await setSourceText(title ? 'himno_numero' : 'verso_numero', number)
      await setSourceText(title ? 'himno_titulo' : 'verso_contenido', text)
      for (const [name, visible] of [
        ['himno_numero', title],
        ['himno_titulo', title],
        ['verso_numero', !title],
        ['verso_contenido', !title],
      ] as const) {
        const item = obsStore.sourceList.find((source) => source.sourceName === name)
        if (!item || item.sceneItemEnabled === visible) continue
        visibilityChanged = true
        await setSourceVisibility(name, visible, sceneName)
      }
      const { currentProgramSceneName } = await obs.call('GetCurrentProgramScene')
      if (switchToScene) {
        if (currentProgramSceneName !== sceneName) {
          await setCurrentScene(sceneName)
          return
        }
      }
      // Text inputs are shared with Studio Mode's program copy. Updating a
      // verse already on screen needs no scene transition (or preview swap).
      if (!visibilityChanged) {
        return
      }
      const { studioModeEnabled } = await obs.call('GetStudioModeEnabled')
      if (!studioModeEnabled) return
      if (currentProgramSceneName === sceneName) {
        // Refresh the studio-mode copy of this scene, never transition whatever
        // unrelated scene the operator happens to have selected in Preview.
        await setCurrentScene(sceneName, true)
      }
    })
    displayQueue = update.catch(() => {})
    return update
  }
  async function connect() {
    retryConnect = connect
    if (connected.value) return
    if (pendingConnection) return pendingConnection
    clearRetry()
    pendingConnection = openConnection()
    try {
      await pendingConnection
    } finally {
      pendingConnection = undefined
    }
  }

  async function openConnection() {
    connecting.value = true
    const url = `ws://${store.obsWebsocketUrl || defaultValues.obsWebsocketUrl}`
    try {
      await obs.connect(url, undefined, {
        eventSubscriptions: EventSubscription.All | EventSubscription.Vendors,
      })
      await getScenes()
      if (obsStore.sceneList.find((s) => s.sceneName === store.onSearchHymnScene)) {
        sceneStatus.scene = true
        await getSceneItems(store.onSearchHymnScene)
      } else {
        sceneStatus.scene = false
        sceneStatus.source = {
          himnoNumero: false,
          himnoTitulo: false,
          versoNumero: false,
          versoContenido: false,
        }
      }
      connected.value = true
    } catch {
      connected.value = false
      await obs.disconnect().catch(() => {})
      scheduleRetry()
    } finally {
      connecting.value = false
    }
  }

  async function disconnect() {
    retryConnect = undefined
    clearRetry()
    await pendingConnection
    await obs.disconnect()
    connected.value = false
    clearObsTheme()
  }

  async function reconnect() {
    if (restarting) return
    restarting = true
    try {
      await disconnect()
    } finally {
      restarting = false
    }
    await connect()
  }

  async function getScenes() {
    const { scenes } = await obs.call('GetSceneList')
    obsStore.sceneList = scenes
    return scenes
  }

  async function readSceneItems(sceneName: string) {
    const { sceneItems } = await obs.call('GetSceneItemList', { sceneName })
    const items = sceneItems.filter((item) => !item.isGroup)
    for (const item of sceneItems) {
      if (!item.isGroup) continue
      const group = await obs.call('GetGroupSceneItemList', {
        sceneName: item.sourceName as string,
      })
      items.push(...group.sceneItems.map((child) => ({ ...child, groupName: item.sourceName })))
    }
    return items
  }

  async function getSceneItems(sceneName: string) {
    const sceneItems = await readSceneItems(sceneName)
    obsStore.sourceList = sceneItems
    for (const key of Object.keys(hymnSources) as (keyof typeof hymnSources)[]) {
      sceneStatus.source[key] = sceneItems.some(
        (item) => item.sourceName === hymnSources[key] && isTextInput(item.inputKind),
      )
    }
  }

  async function inspectLyricsLayout(sceneName: string, includeShared = false) {
    const inputName = hymnSources.versoContenido
    const items = sceneName ? await readSceneItems(sceneName) : []
    const item = items.find((item) => item.sourceName === inputName && isTextInput(item.inputKind))
    if (!item && !includeShared) return
    const sceneItemId = item?.sceneItemId
    const owner = typeof item?.groupName === 'string' ? item.groupName : sceneName

    const [{ inputKind, inputSettings }, transform] = await Promise.all([
      obs.call('GetInputSettings', { inputName }),
      typeof sceneItemId === 'number' &&
        obs.call('GetSceneItemTransform', { sceneName: owner, sceneItemId }),
    ])
    const wraps = inputKind.startsWith('text_gdiplus')
      ? inputSettings.extents === true &&
        inputSettings.extents_wrap === true &&
        Number(inputSettings.extents_cx) > 0 &&
        Number(inputSettings.extents_cy) > 0
      : inputSettings.word_wrap === true && Number(inputSettings.custom_width) >= 100

    return {
      inputKind,
      inputSettings,
      owner,
      sceneItemId,
      wraps,
      scales: !!transform && transform.sceneItemTransform.boundsType !== 'OBS_BOUNDS_NONE',
    }
  }

  async function inspectSceneSetup() {
    const [scenes, { inputs }, { groups }] = await Promise.all([
      getScenes(),
      obs.call('GetInputList'),
      obs.call('GetGroupList'),
    ])
    const sceneNames = scenes.map((scene) => scene.sceneName as string)
    const occupiedNames = [...sceneNames, ...inputs.map((input) => input.inputName), ...groups]
    const sceneResources = await Promise.all(
      sceneNames.map(async (name) => ({ name, items: await readSceneItems(name) })),
    )
    const sources = Object.values(hymnSources).map((name) => {
      const input = inputs.find((input) => input.inputName === name)
      return {
        name,
        exists: occupiedNames.includes(name),
        compatible: isTextInput(input?.inputKind),
        scenes: sceneResources
          .filter(({ items }) => items.some((item) => item.sourceName === name))
          .map(({ name }) => name),
      }
    })
    const completeScenes = sceneNames.filter((sceneName) =>
      sources.every((source) => source.compatible && source.scenes.includes(sceneName)),
    )
    return { sceneNames, occupiedNames, sources, completeScenes }
  }

  async function waitForTransition() {
    const deadline = Date.now() + 30_000
    do {
      // OBS may acknowledge the request before the first transition frame.
      await new Promise((resolve) => setTimeout(resolve, 50))
      const { transitionCursor } = await obs.call('GetCurrentSceneTransitionCursor')
      if (!(transitionCursor > 0 && transitionCursor < 1)) return
    } while (Date.now() < deadline)
    throw new Error('La transición de OBS no ha terminado.')
  }

  async function setCurrentScene(sceneName: string, preservePreview = false) {
    const { studioModeEnabled } = await obs.call('GetStudioModeEnabled')
    if (!studioModeEnabled) {
      await obs.call('SetCurrentProgramScene', { sceneName })
      return
    }
    await waitForTransition()
    const { currentPreviewSceneName } = await obs.call('GetCurrentPreviewScene')
    // Recheck after waiting: an operator may have taken another scene live.
    if (preservePreview) {
      const { currentProgramSceneName } = await obs.call('GetCurrentProgramScene')
      if (currentProgramSceneName !== sceneName) return
    }
    await obs.call('SetCurrentProgramScene', { sceneName })
    await waitForTransition()
    if (preservePreview && currentPreviewSceneName !== sceneName) {
      const latest = await obs.call('GetSceneList')
      // OBS's "swap preview/program" option can replace Preview after the fade.
      // Restore it only if it still shows the scene our refresh put there.
      if (
        latest.currentProgramSceneName === sceneName &&
        latest.currentPreviewSceneName === sceneName
      ) {
        await obs.call('SetCurrentPreviewScene', { sceneName: currentPreviewSceneName })
      }
    }
  }

  async function setSourceVisibility(
    sourceName: string,
    visible: boolean,
    sceneName = store.onSearchHymnScene,
  ) {
    const sceneItem = obsStore.sourceList.find((s) => s.sourceName === sourceName)
    if (!sceneItem) return
    await obs.call('SetSceneItemEnabled', {
      sceneName: sceneItem.groupName ?? sceneName,
      sceneItemId: sceneItem.sceneItemId,
      sceneItemEnabled: visible,
    })
  }

  async function setSourceText(sourceName: string, text = '') {
    await obs.call('SetInputSettings', {
      inputName: sourceName,
      inputSettings: {
        text: text,
      },
    })
  }

  async function createScene(sceneName = store.onSearchHymnScene) {
    await obs.call('CreateScene', { sceneName })
  }

  async function addExistingSource(sceneName: string, sourceName: HymnSource) {
    await obs.call('CreateSceneItem', { sceneName, sourceName })
  }

  function lyricsArea(baseWidth: number, baseHeight: number) {
    const positionX = Math.round(baseWidth * 0.06)
    const positionY = Math.round(baseHeight * 0.08)
    return {
      positionX,
      positionY,
      width: baseWidth - 2 * positionX,
      height: Math.round(baseHeight * 0.82),
    }
  }

  async function applyLyricsLayout(sceneName: string) {
    const layout = await inspectLyricsLayout(sceneName, true)
    if (!layout || !isTextInput(layout.inputKind)) throw new Error('Fuente de texto no disponible')
    const { inputKind, inputSettings, owner, sceneItemId, wraps, scales } = layout
    if (!wraps) {
      const { baseWidth, baseHeight } = await obs.call('GetVideoSettings')
      const { width, height } = lyricsArea(baseWidth, baseHeight)
      const patch: Record<string, boolean | number> = inputKind.startsWith('text_gdiplus')
        ? {
            extents: true,
            extents_wrap: true,
            extents_cx:
              inputSettings.extents && Number(inputSettings.extents_cx) > 0
                ? Number(inputSettings.extents_cx)
                : width,
            extents_cy:
              inputSettings.extents && Number(inputSettings.extents_cy) > 0
                ? Number(inputSettings.extents_cy)
                : height,
          }
        : {
            word_wrap: true,
            custom_width:
              Number(inputSettings.custom_width) >= 100
                ? Number(inputSettings.custom_width)
                : Math.min(width, 4096),
          }
      await obs.call('SetInputSettings', {
        inputName: hymnSources.versoContenido,
        inputSettings: patch,
        overlay: true,
      })
    }
    if (scales && typeof sceneItemId === 'number') {
      await obs.call('SetSceneItemTransform', {
        sceneName: owner,
        sceneItemId,
        sceneItemTransform: { boundsType: 'OBS_BOUNDS_NONE' },
      })
    }
  }

  async function createLyricsSource(sceneName: string, inputKind: string) {
    const [{ baseWidth, baseHeight }, { defaultInputSettings }] = await Promise.all([
      obs.call('GetVideoSettings'),
      obs.call('GetInputDefaultSettings', { inputKind }),
    ])
    const { positionX, positionY, width, height } = lyricsArea(baseWidth, baseHeight)
    const size = Math.max(1, Math.round(Math.min(baseHeight, (baseWidth * 9) / 16) * 0.055))
    const textArea: Record<string, boolean | number> = inputKind.startsWith('text_gdiplus')
      ? { extents: true, extents_wrap: true, extents_cx: width, extents_cy: height }
      : { custom_width: Math.min(width, 4096), word_wrap: true }

    const { sceneItemId } = await obs.call('CreateInput', {
      sceneName,
      inputName: hymnSources.versoContenido,
      inputKind,
      inputSettings: {
        ...textArea,
        font: { ...(defaultInputSettings.font as Record<string, unknown>), size },
      },
    })

    try {
      await obs.call('SetSceneItemTransform', {
        sceneName,
        sceneItemId,
        sceneItemTransform: { positionX, positionY, boundsType: 'OBS_BOUNDS_NONE' },
      })
    } catch (error) {
      // Remove only the item created here so the setup can be retried.
      await obs.call('RemoveSceneItem', { sceneName, sceneItemId }).catch(() => {})
      throw error
    }
  }

  async function createSource(inputName: HymnSource, sceneName = store.onSearchHymnScene) {
    try {
      const { inputKinds } = await obs.call('GetInputKindList')
      const inputKind = inputKinds.filter(isTextInput).sort((a, b) => {
        const family = Number(b.startsWith('text_gdiplus')) - Number(a.startsWith('text_gdiplus'))
        return (
          family || Number(b.match(/_v(\d+)$/)?.[1] ?? 0) - Number(a.match(/_v(\d+)$/)?.[1] ?? 0)
        )
      })[0]
      if (!inputKind) throw new Error('OBS no ofrece un tipo de fuente de texto compatible.')
      if (inputName === hymnSources.versoContenido) {
        await createLyricsSource(sceneName, inputKind)
        return
      }
      await obs.call('CreateInput', {
        sceneName,
        inputName,
        inputKind,
      })
    } catch (error) {
      throw new Error(
        `No se pudo crear «${inputName}»: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  function on(
    event: 'SceneListChanged' | 'SceneItemCreated' | 'SceneItemRemoved',
    callback: (data: any) => void,
  ) {
    obs.on(event, callback)
  }

  return {
    on,
    connect,
    disconnect,
    reconnect,
    connected,
    connecting,
    displayHymn,
    getSceneItems,
    setCurrentScene,
    setSourceVisibility,
    setSourceText,
    createScene,
    createSource,
    addExistingSource,
    inspectLyricsLayout,
    applyLyricsLayout,
    inspectSceneSetup,
  }
}
