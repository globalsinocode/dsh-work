<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'

import CollabShell from '@/layouts/CollabShell.vue'

const route = useRoute()
const publicRoute = computed(() => Boolean(route.meta.public))
const shellRoute = computed(() => route.matched.length > 0 && !publicRoute.value)
</script>

<template>
  <router-view v-if="publicRoute" />
  <CollabShell v-else-if="shellRoute" />
</template>
