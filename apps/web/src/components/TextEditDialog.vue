<script setup lang="ts">
import Button from "primevue/button";
import Dialog from "primevue/dialog";
import Textarea from "primevue/textarea";
import { Trash2 } from "lucide-vue-next";

withDefaults(defineProps<{ visible: boolean; header: string; placeholder: string; canUpdate: boolean; canDelete?: boolean }>(), { canDelete: true });
const model = defineModel<string>({ required: true });
defineEmits<{ "update:visible": [value: boolean]; update: []; delete: [] }>();
</script>

<template>
  <Dialog :visible="visible" modal :header="header" :style="{ width: 'min(420px, 92vw)' }" @update:visible="$emit('update:visible', $event)">
    <div class="dialog-form">
      <Textarea v-model="model" :placeholder="placeholder" :aria-label="placeholder" rows="2" auto-resize />
    </div>
    <div class="dialog-actions text-edit-actions">
      <Button class="task-row-icon-button" title="Delete" aria-label="Delete" severity="danger" text :disabled="canDelete === false" @click="$emit('delete')">
        <Trash2 :size="16" />
      </Button>
      <Button label="Update" :disabled="!canUpdate" @click="$emit('update')" />
    </div>
  </Dialog>
</template>
