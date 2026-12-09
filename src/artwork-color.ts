export type ArtworkColor = { accent: string; dark: string; ink: string };

/** Palette extraction is intentionally bounded and never reads cross-origin pixels. */
export async function colorFromArtwork(id: string): Promise<ArtworkColor> {
  if (!/^[\w-]{11}$/.test(id)) throw new Error('No artwork for this track.');
  const image = new Image();
  image.crossOrigin = 'anonymous';
  image.src = `/api/artwork/${id}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = 48;
  canvas.height = 48;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Canvas unavailable.');
  context.drawImage(image, 0, 0, 48, 48);
  const pixels = context.getImageData(0, 0, 48, 48).data;
  const buckets = new Float64Array(36);
  for (let i = 0; i < pixels.length; i += 16) {
    const r = pixels[i] / 255, g = pixels[i + 1] / 255, b = pixels[i + 2] / 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), chroma = max - min;
    const brightness = (max + min) / 2;
    if (chroma < .12 || brightness < .14 || brightness > .88) continue;
    let hue = 0;
    if (max === r) hue = ((g - b) / chroma) % 6;
    else if (max === g) hue = (b - r) / chroma + 2;
    else hue = (r - g) / chroma + 4;
    hue = ((hue * 60) + 360) % 360;
    buckets[Math.floor(hue / 10)] += chroma * (1 - Math.abs(brightness - .48));
  }
  const strongest = buckets.indexOf(Math.max(...buckets));
  if (buckets[strongest] < .3) throw new Error('No dominant color found.');
  const hue = strongest * 10 + 5;
  return { accent: `hsl(${hue} 82% 74%)`, dark: `hsl(${hue} 62% 56%)`, ink: '#211822' };
}
