import { useLocale } from './LocaleContext.tsx';
import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { assistantsRpc } from '../rpc.ts';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

export function ImportTemplateDialog() {
  const { t, rpcMessage } = useLocale();
  const rpc = useRpc<typeof assistantsRpc>();
  const [open, setOpen] = useState(false);
  const [json, setJson] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const attempts = useRef(new Map<string, string>());

  async function submit() {
    setBusy(true);
    setError('');
    try {
      if (new Blob([json]).size > 256 * 1024) {
        setError(t('templateImportTooLarge'));
        return;
      }
      let payload: unknown;
      try {
        payload = JSON.parse(json);
      } catch {
        setError(t('templateImportMalformed'));
        return;
      }
      let requestId = attempts.current.get(json);
      if (!requestId) {
        requestId = crypto.randomUUID();
        attempts.current.set(json, requestId);
      }
      let result;
      try {
        result = await rpc.call('templateImport', { payload, requestId });
      } catch {
        setError(t('templateImportNetworkFailed'));
        return;
      }
      if (!result.ok) {
        setError(rpcMessage(result));
        return;
      }
      attempts.current.delete(json);
      toast.success(t('templateImported'));
      setJson('');
      setOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild><button type="button" className="assistants-button">{t('importTemplate')}</button></DialogTrigger>
    <DialogContent className="assistants-template-import assistants-overlay-tokens max-h-[85vh] overflow-y-auto">
      <DialogHeader><DialogTitle>{t('importTemplateTitle')}</DialogTitle>
        <DialogDescription>{t('templateImportHint')}</DialogDescription></DialogHeader>
      <label className="assistants-field">{t('templateFile')}
        <input type="file" accept=".json,.pals.json,application/json" onChange={event => {
          const file = event.target.files?.[0];
          if (!file) return;
          if (file.size > 256 * 1024) { setError(t('templateImportTooLarge')); return; }
          void file.text().then(text => { setJson(text); setError(''); }).catch(() => setError(t('templateFileReadFailed')));
        }} />
      </label>
      <label className="assistants-field">{t('pasteTemplateJson')}
        <textarea className="assistants-control" rows={9} value={json} onChange={event => setJson(event.target.value)} />
      </label>
      {error && <p role="alert" className="assistants-error">{error}</p>}
      <DialogFooter>
        <button type="button" className="assistants-button assistants-primary" disabled={busy || !json.trim()} onClick={() => void submit()}>{t('importTemplate')}</button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

