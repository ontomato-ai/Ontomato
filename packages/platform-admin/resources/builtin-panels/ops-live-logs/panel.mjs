import { onBeforeUnmount, ref } from "vue";
import { mountPanel, usePanelContext } from "@ontomato/sdk/panel";

await mountPanel({
  setup() {
    const { t } = usePanelContext();
    const splitContainer = ref(null);
    const leftPercent = ref(50);
    const isDragging = ref(false);
    let cleanupDragListeners = null;

    function stopDragging() {
      if (cleanupDragListeners) {
        cleanupDragListeners();
        cleanupDragListeners = null;
      }
      isDragging.value = false;
    }

    function onDragStart(event) {
      if (event.button !== 0) return;
      event.preventDefault();
      stopDragging();
      isDragging.value = true;
      const startX = event.clientX;
      const startPercent = leftPercent.value;
      function onMove(moveEvent) {
        const containerW = splitContainer.value?.clientWidth || 800;
        const deltaPercent = ((moveEvent.clientX - startX) / containerW) * 100;
        leftPercent.value = Math.max(25, Math.min(75, startPercent + deltaPercent));
      }
      function onUp() {
        stopDragging();
      }
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
      window.addEventListener("blur", onUp);
      cleanupDragListeners = () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        window.removeEventListener("blur", onUp);
      };
    }

    onBeforeUnmount(stopDragging);

    return {
      t,
      splitContainer,
      leftPercent,
      isDragging,
      onDragStart,
    };
  },
});
