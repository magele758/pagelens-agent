import { always } from '@antithesishq/bombadil';
import { actions, extract } from '@antithesishq/bombadil/browser';
import { readGraph } from './graph-state.js';
import { collectPointerControls, enter, pointerAction, probePointerTarget } from './dom-actions.js';
export { noUncaughtExceptions } from '@antithesishq/bombadil/browser/defaults/properties';

const state = extract(readGraph);
const pointerLayout = extract(({ document, window }) => {
  const fields = ['query', 'domain'].map(id => {
    const el = document.getElementById(id);
    const probe = probePointerTarget(document, window, el);
    return { id, ...probe };
  });
  const controls = collectPointerControls(document, window, ['#topics button', '#edges button']);
  const occludedControls = controls.filter(c => c.occluded).map(c => ({ selector: c.selector, index: c.index, occluder: c.occluder }));
  const occludedFields = fields.filter(f => !f.hit).map(f => ({ id: f.id, inViewport: f.inViewport, occluder: f.occluder }));
  return {
    controls,
    reachable: occludedFields.length === 0 && occludedControls.length === 0,
    occludedFields,
    occludedControls,
  };
});

export const filtersMatchTopicIndex = always(() => !state.current.ready || state.current.topicsMatch);
export const selectionMatchesMap = always(() => !state.current.ready || state.current.selectionMatches);
export const sourcesBelongToSelectedTopic = always(() => !state.current.ready || state.current.sourcesMatch);
export const graphControlsAreUnoccluded = always(() => !state.current.ready || pointerLayout.current.reachable);

export const browseGraph = actions(() => {
  if (!state.current.ready) return ['Wait'];
  const choices = ['', 'queue', 'Notebook', 'no-match'].map(query => enter('query', query));
  for (const domain of ['', 'Research', 'Engineering']) choices.push(enter('domain', domain));
  for (const control of pointerLayout.current.controls) {
    const act = pointerAction(control);
    if (act) choices.push(act);
  }
  return choices;
});
