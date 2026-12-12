<script setup lang="ts">
import type { OBSEventTypes } from 'obs-websocket-js'
import Message from 'primevue/message'
import { computed, ref, watch } from 'vue'
import { useObs } from '../composables/obs'
import { useObsStore, useSettingsStore } from '../store'
import BasicDialog from './BasicDialog.vue'
import BaseButton from './commons/BaseButton.vue'
import InputSelect from './commons/InputSelect.vue'
import InputText from './commons/InputText.vue'

const store = useSettingsStore()
const obsStore = useObsStore()
const {
  on,
  connected,
  getSceneItems,
  inspectLyricsLayout,
  applyLyricsLayout,
  inspectSceneSetup,
  createScene,
  createSource,
  addExistingSource,
} = useObs()

type Inventory = Awaited<ReturnType<typeof inspectSceneSetup>>
type Source = Inventory['sources'][number]

const dialog = ref<InstanceType<typeof BasicDialog> | null>(null)
const inventory = ref<Inventory>()
const selectedScene = ref('')
const newSceneName = ref('')
const loading = ref(false)
const applying = ref(false)
const fixing = ref(false)
const fixed = ref(false)
const error = ref('')
const lyricsLayout = ref<Awaited<ReturnType<typeof inspectLyricsLayout>>>()
const lyricsCheckFailed = ref(false)
const hasLyricsWarning = computed(() =>
  Boolean(lyricsLayout.value && (!lyricsLayout.value.wraps || lyricsLayout.value.scales)),
)

const sceneName = computed(() => selectedScene.value || newSceneName.value.trim())
const sceneOptions = computed(() => [
  ...(inventory.value?.sceneNames.map((name) => ({
    label: inventory.value?.completeScenes.includes(name) ? name + ' (con las 4 fuentes)' : name,
    value: name,
  })) ?? []),
  { label: 'Crear escena nueva…', value: '' },
])
const newNameError = computed(() => {
  if (selectedScene.value || !inventory.value) return ''
  if (inventory.value.sources.some((source) => source.name === sceneName.value)) {
    return 'Ese nombre se usa para una fuente del Himnario. Escribe otro nombre.'
  }
  if (!inventory.value.occupiedNames.includes(sceneName.value)) return ''
  return inventory.value.sceneNames.includes(sceneName.value)
    ? 'Ya existe una escena con ese nombre. Selecciónala en la lista.'
    : 'Otra fuente de OBS usa ese nombre. Escribe un nombre distinto.'
})
const hasConflict = computed(() =>
  inventory.value?.sources.some((source) => source.exists && !source.compatible),
)
const sharedSources = computed(() =>
  (inventory.value?.sources ?? [])
    .filter((source) => source.compatible && !source.scenes.includes(selectedScene.value))
    .map((source) => source.name),
)
const ready = computed(() => inventory.value?.completeScenes.includes(selectedScene.value))
const actionLabel = computed(() => {
  if (applying.value) return 'Configurando…'
  if (ready.value) return 'Usar esta escena'
  if (sharedSources.value.length) {
    return selectedScene.value ? 'Añadir fuentes compartidas' : 'Crear escena y compartir fuentes'
  }
  return selectedScene.value ? 'Crear fuentes' : 'Crear escena y fuentes'
})

watch(connected, async (isConnected, _, onCleanup) => {
  if (!isConnected) return
  let stale = false
  onCleanup(() => (stale = true))
  const { scene, source } = obsStore.sceneStatus
  if (scene && Object.values(source).every(Boolean)) {
    const layout = await inspectLyricsLayout(store.onSearchHymnScene).catch(() => undefined)
    if (stale || !layout || (layout.wraps && !layout.scales)) return
  }
  dialog.value?.open()
  void loadInventory()
})

watch(
  [connected, inventory, selectedScene],
  async ([isConnected, current, scene], _, onCleanup) => {
    lyricsLayout.value = undefined
    fixed.value = false
    lyricsCheckFailed.value = false
    if (
      !isConnected ||
      !current?.sources.some((source) => source.name === 'verso_contenido' && source.compatible)
    )
      return

    let stale = false
    onCleanup(() => (stale = true))
    try {
      const layout = await inspectLyricsLayout(scene, true)
      if (!stale) lyricsLayout.value = layout
    } catch {
      if (!stale) lyricsCheckFailed.value = true
    }
  },
)

watch([selectedScene, newSceneName], () => {
  error.value = ''
})

on('SceneListChanged', checkScene)
on('SceneItemCreated', checkSource)
on('SceneItemRemoved', checkSource)

function checkScene({ scenes }: OBSEventTypes['SceneListChanged']) {
  obsStore.sceneStatus.scene = scenes.some((scene) => scene.sceneName === store.onSearchHymnScene)
}

async function checkSource({
  sceneName,
  sourceName,
}: OBSEventTypes['SceneItemCreated' | 'SceneItemRemoved']) {
  if (sceneName !== store.onSearchHymnScene) {
    return
  }
  if (!['verso_contenido', 'verso_numero', 'himno_titulo', 'himno_numero'].includes(sourceName))
    return
  try {
    await getSceneItems(store.onSearchHymnScene)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

function sourceStatus(source: Source) {
  if (!source.exists) return 'Por crear'
  if (!source.compatible) return 'Nombre ocupado por un recurso que no es de texto'
  if (!source.scenes.length) return 'Existe en la colección'
  return source.scenes.map((name) => '«' + name + '»').join(', ')
}

async function loadInventory(preserveSelection = false) {
  loading.value = true
  inventory.value = undefined
  error.value = ''
  try {
    const current = await inspectSceneSetup()
    const saved = store.onSearchHymnScene
    if (
      !preserveSelection ||
      (selectedScene.value && !current.sceneNames.includes(selectedScene.value))
    ) {
      selectedScene.value =
        current.completeScenes.find((name) => name === saved) ??
        current.completeScenes[0] ??
        current.sceneNames.find((name) => name === saved) ??
        ''
      newSceneName.value = current.sceneNames.includes(saved) ? '' : saved || 'Himnario'
    }
    inventory.value = current
  } catch {
    error.value = 'No se pudo revisar la colección de OBS. Vuelve a intentarlo.'
  } finally {
    loading.value = false
  }
}

async function fixLyrics() {
  if (fixing.value || applying.value || !connected.value || !hasLyricsWarning.value) return
  const scene = selectedScene.value
  fixing.value = true
  error.value = ''
  try {
    await applyLyricsLayout(scene)
    const layout = await inspectLyricsLayout(scene, true)
    if (!connected.value || selectedScene.value !== scene) return
    lyricsLayout.value = layout
    if (!layout || hasLyricsWarning.value) throw new Error()
    fixed.value = true
  } catch {
    error.value = 'No se pudieron confirmar todos los ajustes en OBS. Vuelve a comprobar la fuente.'
  } finally {
    fixing.value = false
  }
}

async function applySetup() {
  const target = sceneName.value
  if (applying.value || !connected.value || !target || newNameError.value || hasConflict.value)
    return
  applying.value = true
  error.value = ''
  const create = !selectedScene.value
  const approvedToShare = sharedSources.value
  try {
    const current = await inspectSceneSetup()
    inventory.value = current
    if (newNameError.value) return
    if (!create && !current.sceneNames.includes(target)) {
      throw new Error('La escena seleccionada ya no existe en OBS. Elige otra escena.')
    }
    const missing = current.sources.filter((source) => !source.scenes.includes(target))
    const conflict = current.sources.find((source) => source.exists && !source.compatible)
    if (conflict) {
      throw new Error('El nombre «' + conflict.name + '» está ocupado en OBS.')
    }
    if (missing.some((source) => source.compatible && !approvedToShare.includes(source.name))) {
      throw new Error(
        'Aparecieron fuentes existentes. Revisa la lista y confirma si quieres compartirlas.',
      )
    }
    if (create) {
      await createScene(target)
      selectedScene.value = target
    }
    for (const source of missing) {
      if (source.compatible) await addExistingSource(target, source.name)
      else await createSource(source.name, target)
    }
    await getSceneItems(target)
    if (!Object.values(obsStore.sceneStatus.source).every(Boolean)) {
      throw new Error('OBS todavía no muestra las cuatro fuentes de texto en esta escena.')
    }
    obsStore.sceneStatus.scene = true
    store.onSearchHymnScene = target
    store.$persist()
    dialog.value?.close()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
    await inspectSceneSetup()
      .then((current) => {
        inventory.value = current
      })
      .catch(() => {})
  } finally {
    applying.value = false
  }
}
</script>

<template>
  <BasicDialog ref="dialog" title="Configurar escena de himnos">
    <p v-if="loading" class="text-sm" role="status">Buscando las fuentes en OBS…</p>
    <fieldset
      v-else-if="inventory"
      :disabled="fixing || applying || !connected"
      class="min-w-0 space-y-3 text-sm"
    >
      <div class="space-y-1">
        <label id="setup-scene-label" for="setup-scene" class="block font-semibold">
          Escena de OBS
        </label>
        <InputSelect
          id="setup-scene"
          v-model="selectedScene"
          :options="sceneOptions"
          :disabled="fixing || applying || !connected"
          aria-labelledby="setup-scene-label"
        />
      </div>
      <div v-if="!selectedScene" class="space-y-1">
        <label for="setup-scene-name" class="block">Nombre de la escena nueva</label>
        <InputText
          id="setup-scene-name"
          v-model="newSceneName"
          :aria-invalid="Boolean(newNameError)"
          :aria-describedby="newNameError ? 'setup-scene-name-error' : undefined"
        />
        <p v-if="newNameError" id="setup-scene-name-error">{{ newNameError }}</p>
      </div>
      <div>
        <h3 class="mb-1 font-semibold">Fuentes en la colección de OBS</h3>
        <dl class="divide-y divide-obs-base rounded-sm bg-obs-control">
          <div
            v-for="source in inventory.sources"
            :key="source.name"
            class="flex flex-wrap items-baseline justify-between gap-x-3 px-2.5 py-1.5 [overflow-wrap:anywhere]"
          >
            <dt class="font-semibold">{{ source.name }}</dt>
            <dd>{{ sourceStatus(source) }}</dd>
          </div>
        </dl>
      </div>
      <p v-if="hasConflict">
        Renombra en OBS los recursos que ocupan esos nombres y actualiza la lista.
      </p>
      <p v-else-if="sharedSources.length">
        Las fuentes existentes que falten se compartirán entre escenas. Los cambios de texto y
        estilo se verán en todas las escenas que las usen.
      </p>
      <p v-else-if="ready">Esta escena ya tiene las cuatro fuentes de texto.</p>
      <Message v-if="hasLyricsWarning" severity="warn" :closable="false">
        <p>
          La fuente «verso_contenido» puede mostrar la letra con tamaños distintos o fuera de su
          zona.
        </p>
        <p v-if="lyricsLayout?.scales">
          En OBS, abre Editar transformación y quita el ajuste en Límites.
        </p>
        <p v-if="!lyricsLayout?.wraps">
          En las propiedades de la fuente, define el ancho del texto y activa el salto de línea.
          Estos cambios se verán en todas las escenas que usen la fuente.
        </p>
        <BaseButton class="mt-2" :disabled="fixing || applying || !connected" @click="fixLyrics">
          {{ fixing ? 'Aplicando…' : 'Aplicar ajustes' }}
        </BaseButton>
      </Message>
      <Message v-if="fixed" severity="success" :closable="false"
        >Ajustes de letra verificados en OBS.</Message
      >
      <Message v-if="lyricsCheckFailed" severity="warn" :closable="false">
        No se pudo comprobar el ajuste de la letra en OBS.
      </Message>
    </fieldset>
    <Message v-if="error" class="mt-3" severity="error" :closable="false">{{ error }}</Message>
    <template #footer>
      <BaseButton
        v-if="!hasConflict && (lyricsCheckFailed || hasLyricsWarning)"
        :disabled="fixing || applying || !connected"
        @click="loadInventory(true)"
      >
        Volver a comprobar
      </BaseButton>
      <BaseButton
        v-if="hasConflict"
        class="ml-auto"
        :disabled="fixing || applying || !connected"
        @click="loadInventory(true)"
      >
        Actualizar lista
      </BaseButton>
      <BaseButton
        v-else-if="inventory"
        class="ml-auto"
        :disabled="fixing || applying || !connected || !sceneName || !!newNameError || hasConflict"
        @click="applySetup"
      >
        {{ actionLabel }}
      </BaseButton>
      <BaseButton
        v-else-if="!loading"
        class="ml-auto"
        :disabled="!connected"
        @click="loadInventory()"
      >
        Reintentar
      </BaseButton>
    </template>
  </BasicDialog>
</template>
