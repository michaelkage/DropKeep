export function buildCaptureBookmarklet(instanceUrl: string): string {
  let base: URL;
  try {
    base = new URL(instanceUrl.trim());
  } catch {
    throw new Error('Enter a valid DropKeep URL, including https:// or http://.');
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('DropKeep URL must use HTTPS or HTTP.');
  }
  base.search = '';
  base.hash = '';
  const destination = base.toString();
  const script = `(()=>{const target=new URL(${JSON.stringify(destination)});target.searchParams.set('capture','1');target.searchParams.set('captureTitle',document.title||'');target.searchParams.set('captureUrl',location.href);target.searchParams.set('captureText',(window.getSelection()?.toString()||'').trim());window.open(target.toString(),'_blank','noopener,noreferrer');})()`;
  return `javascript:${script}`;
}
