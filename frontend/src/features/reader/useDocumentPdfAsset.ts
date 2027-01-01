import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Page } from '../../runtime/edits/contracts';
import type { ContentRepository } from '../../runtime/edits/ports';
import { isStorageFull } from '../../runtime/edits/fileArrivals';
import { useFileArrival } from '../library/files/useFileArrivals';
import { canonicalJson } from '../../runtime/edits/editModel';
import { assertCanonicalPdfResource, canonicalPdfResourceBinding,
  type CanonicalPdfResourceBinding, type CanonicalPdfResourceIdentity } from './pdf/canonicalPdfResource';
import { openPdfKey, takePdf } from './pdf/openPdf';
import { openPdfs, OTHER_SIDE_BYTES, type OpenPdf, type OpenPdfAsset } from './pdf/openPdfs';

type Resources = Pick<ContentRepository, 'scope' | 'readResource' | 'arrivals'>;
type Request = { resources: Resources; identity: CanonicalPdfResourceIdentity };
type Proof = { request: Request; generation: number; pdf: OpenPdf };
const failure = 'PDFを読み込めません。保存データを確認して再試行してください。';
const notReceived = 'PDFを受け取れませんでした。接続を確認して再試行してください。';
const noRoom = '端末の空きが足りないため、PDFを保存できません。空きを増やしてから再試行してください。';

/** Local resource proof and current-page admission have separate lifetimes.
 * Page/annotation changes never restart a verified resource read or create a URL.
 * A PDF that is still open, for the other side or from a moment ago, is there before anything is painted. */
export function useDocumentPdfAsset(resources: Resources, page: Page | null, attempt: number): {
  asset: OpenPdfAsset | null; error: string; /** Why there is no page yet, when its file is still to arrive. */ waiting: string;
} {
  const background = page?.background.kind === 'pdf' ? page.background : null;
  // A read waits for a file that is on its way. One given up without a connection starts again when there is one.
  const { place, text: waiting } = useFileArrival(resources, background?.resourceId), offline = place === 'offline';
  const [arrivals, setArrivals] = useState(0), awaited = useRef(false);
  const resourceKey = background ? canonicalJson({ scope: resources.scope,
    resourceId: background.resourceId, sourceRevision: background.sourceRevision, attempt, offline, arrivals }) : null;
  const request = useMemo<Request | null>(() => {
    if (!resourceKey) return null;
    const { scope, resourceId, sourceRevision } = JSON.parse(resourceKey) as CanonicalPdfResourceIdentity;
    return { resources, identity: Object.freeze({ scope: Object.freeze(scope), resourceId, sourceRevision }) };
  }, [resources, resourceKey]);

  let currentBinding: CanonicalPdfResourceBinding | null = null;
  let invalidPage = false;
  if (background && page) {
    try { currentBinding = canonicalPdfResourceBinding(resources.scope, page); }
    catch { invalidPage = true; }
  }
  // Canonical serialization deliberately excludes annotations and lifecycle versions.
  // Parse the immutable descriptor rather than depending on the mutable Page object.
  const pageKey = currentBinding ? canonicalJson(currentBinding) : null;
  const binding = useMemo<CanonicalPdfResourceBinding | null>(() => {
    if (!pageKey) return null;
    const value = JSON.parse(pageKey) as CanonicalPdfResourceBinding;
    return Object.freeze({ ...value, scope: Object.freeze(value.scope) });
  }, [pageKey]);
  const [proof, setProof] = useState<Proof | null>(null);
  const [failed, setFailed] = useState<{ request: Request; generation: number; full: boolean } | null>(null);
  // It came after all, with the rest: a failed wait for it is taken up again.
  useEffect(() => {
    if (place !== 'here') { awaited.current = true; return; }
    if (awaited.current && failed) setArrivals(value => value + 1);
    awaited.current = false;
  }, [place, failed]);
  const lifetime = useRef({ active: false, generation: 0 });
  const requested = useRef(request); requested.current = request;
  const attempted = useRef(attempt);
  useLayoutEffect(() => {
    const current = lifetime.current, generation = ++current.generation;
    current.active = true;
    const alive = () => current.active && current.generation === generation && requested.current === request
      && !!request && canonicalJson(request.resources.scope) === canonicalJson(request.identity.scope);
    if (request && attempted.current !== attempt) openPdfs.forget(request.resources, openPdfKey(request.identity));
    attempted.current = attempt;
    const lease = request && takePdf(request.resources, request.identity);
    if (lease?.value) setProof({ request: request!, generation, pdf: lease.value });
    else lease?.opened.then(pdf => { if (alive()) setProof({ request: request!, generation, pdf }); })
      .catch((error: unknown) => { if (alive()) setFailed({ request: request!, generation, full: isStorageFull(error) }); });
    return () => {
      current.active = false; current.generation++;
      lease?.release();
    };
  }, [request, attempt]);

  const active = !!request && lifetime.current.active
    && canonicalJson(resources.scope) === canonicalJson(request.identity.scope);
  const verified = active && proof?.request === request && proof.generation === lifetime.current.generation ? proof : null;
  let validPage = false;
  if (binding && verified) {
    // Always revalidate the currently requested page, including while an older
    // resource effect has not cleaned up. A failure never discards valid bytes.
    try { assertCanonicalPdfResource(binding, verified.pdf.metadata, verified.pdf.byteLength); validPage = true; }
    catch { invalidPage = true; }
  }
  const asset = useMemo<OpenPdfAsset | null>(() => validPage && binding && verified
    ? Object.freeze({ binding, url: verified.pdf.url, metadata: verified.pdf.metadata, pdf: verified.pdf }) : null, [validPage, binding, verified]);
  const resourceFailed = active && failed?.request === request && failed.generation === lifetime.current.generation;
  return { asset, waiting: asset ? '' : waiting, error: invalidPage || resourceFailed && !offline ? resourceFailed && failed.full ? noRoom : place === 'coming' ? notReceived : failure : '' };
}

/** The page being read comes first. */
const OTHER_SIDE_AFTER_MS = 300;
/** The PDF of the side not shown, opened once `shown` is there, so that changing sides has nothing to wait for.
 * Only a file that is on this device already; what is wrong with it is told when that side is shown. */
export function useOtherSidePdf(resources: Resources, page: Page | null, shown: OpenPdfAsset | null): OpenPdf | null {
  const background = page?.background.kind === 'pdf' ? page.background : null;
  const { place } = useFileArrival(resources, background?.resourceId);
  const key = background && shown && shown.pdf.byteLength <= OTHER_SIDE_BYTES && place === 'here'
    ? openPdfKey({ scope: resources.scope, resourceId: background.resourceId, sourceRevision: background.sourceRevision }) : null;
  const [opened, setOpened] = useState<{ key: string; pdf: OpenPdf } | null>(null);
  useEffect(() => {
    if (!key) return;
    let lease: ReturnType<typeof takePdf> | undefined, live = true;
    const timer = setTimeout(() => {
      lease = takePdf(resources, JSON.parse(key) as CanonicalPdfResourceIdentity);
      lease.opened.then(pdf => { if (live) setOpened({ key, pdf }); }, () => {});
    }, OTHER_SIDE_AFTER_MS);
    return () => { live = false; clearTimeout(timer); setOpened(null); lease?.release(true); };
  }, [resources, key]);
  return opened?.key === key ? opened.pdf : null;
}
