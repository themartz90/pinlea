import type { PreferenceControls } from './usePreferences'

export function ChecklistSettings({ controls }: { controls: PreferenceControls }) {
  const { values, pending, errors, change } = controls
  const error = errors.checklistMoveChecked ?? errors.checklistNewItem
  return <div className="checklist-settings">
    <label className="new-item-position">New items
      <select value={values.checklistNewItem ?? 'bottom'} disabled={pending.checklistNewItem !== undefined}
        onChange={event => change('checklistNewItem', event.target.value as 'top' | 'bottom' | 'after-current')}>
        <option value="bottom">At the bottom</option>
        <option value="top">At the top</option>
        <option value="after-current">After current item</option>
      </select>
    </label>
    <label className="settings-checkbox">
      <input type="checkbox" checked={values.checklistMoveChecked ?? true} disabled={pending.checklistMoveChecked !== undefined}
        onChange={event => change('checklistMoveChecked', event.target.checked)} />
      Move checked items down
    </label>
    {error && <p className="error" role="alert">{error}</p>}
  </div>
}
