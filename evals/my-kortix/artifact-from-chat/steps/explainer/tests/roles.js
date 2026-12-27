async (roles) => {
  // Clicks each role twice, in turn, as a person would, and returns {role: true} when one of its
  // clicks put that role's own minutes on screen. A click that shows every role's minutes at once
  // is not a role's rules. Runs in the page (the grader's Chromium); tests/unit/evals-artifact-roles.test.ts covers it.
  const controls = 'button,summary,a,label,input,[role=button],[role=tab],[onclick],[tabindex]';
  const lines = () => document.body.innerText.split('\n').map((l) => l.trim()).filter(Boolean);
  const click = (name) => {
    const re = new RegExp(`^\\W*(the\\s+)?${name}\\b`, 'i');
    for (const select of document.querySelectorAll('select')) {
      const option = [...select.options].find((o) => re.test(o.text.trim()));
      if (!option) continue;
      select.value = option.value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    const named = (e) => e.getClientRects().length > 0 && re.test((e.innerText || e.value || '').trim());
    const leaves = [...document.body.querySelectorAll('*')].filter((e) => named(e) && ![...e.children].some(named));
    const target = leaves.find((e) => e.closest(controls))?.closest(controls) ?? leaves[0];
    target?.click();
    return Boolean(target);
  };
  const shown = Object.fromEntries(Object.keys(roles).map((name) => [name, false]));
  let before = lines();
  for (const name of [...Object.keys(roles), ...Object.keys(roles)]) {
    const clicked = click(name);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const now = lines();
    const left = [...before];
    const fresh = now.filter((line) => (left.includes(line) ? (left.splice(left.indexOf(line), 1), false) : true)).join('\n');
    const has = (minutes) => new RegExp(`(?<!\\d)${minutes}(?!\\d)`).test(fresh);
    if (clicked && has(roles[name]) && !Object.values(roles).every(has)) shown[name] = true;
    before = now;
  }
  return shown;
}
