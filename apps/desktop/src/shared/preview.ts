export type Format = 'text' | 'png' | 'jpg' | 'pdf' | 'docx' | 'xlsx' | 'pptx';
export type Preview = { pages: number; label: string } & (
  { kind: 'text'; text: string } |
  { kind: 'bitmap'; width: number; height: number; pixels: Uint8ClampedArray }
);
export const maxCharacters = 1024 * 1024;
export const maxPreviewBytes = 12 * 1024 * 1024;
export const maxEdge = 1800;

export function previewFormat(name: string): Format | undefined {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/u)?.[1];
  if (ext === 'jpeg') return 'jpg';
  if (ext === 'png' || ext === 'jpg' || ext === 'pdf' || ext === 'docx' || ext === 'pptx' || ext === 'xlsx') return ext;
  if (ext && ['txt','log','md','json','jsonl','csv','tsv','yaml','yml','xml','diff','patch','sql','py','js','ts','css','html','htm','svg'].includes(ext)) return 'text';
}

export function previewLimit(format: Format) {
  return format === 'text' ? maxCharacters : maxPreviewBytes;
}
