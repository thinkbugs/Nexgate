<script lang="ts">
  import { ICONS } from "./icons";
  export let name: string = "info";
  export let size: number = 16;
  export let stroke: number = 1.8;
</script>

<svg
  class="ic"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={stroke}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>{@html ICONS[name] || ICONS.info}</svg>
