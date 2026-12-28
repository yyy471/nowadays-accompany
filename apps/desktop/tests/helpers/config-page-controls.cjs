'use strict';

const editor = '.config-role-editor:not([hidden])';
const sheet = '.config-sheet';

// 这些场景验证前台交互。并发的 Electron 窗口会相互遮挡，后台页面会暂停翻页动画和任务轮询。
async function prepareConfigWindow(cmd, evaluate, until) {
  await cmd('Runtime.enable');
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until(() => evaluate("document.readyState !== 'loading' && document.visibilityState === 'visible' && !document.hidden && document.hasFocus()"), '配置窗口就绪并获得焦点');
}

// 只等会影响分区和纸笺操作的动画，忽略持续播放的立绘和加载指示器。
const settled = "![...document.querySelectorAll('.config-leaf,.config-leaf-body,.config-tabs,.config-sheet,.config-scrim')].some(node=>node.getAnimations().some(a=>(a.pending || a.playState==='running') && a.effect?.getTiming().iterations!==Infinity))";
async function waitConfigIdle(evaluate, until, sheetOpen) {
  const sheetState = sheetOpen
    ? "document.querySelector('.config-sheet:not([data-exiting])')?.getClientRects().length"
    : "!document.querySelector('.config-sheet')";
  await until(() => evaluate('!!(' + sheetState + ') && ' + settled), sheetOpen ? '纸笺展开' : '纸笺关闭与分区切换结束');
}

function button(label, scope) {
  return `[...document.querySelectorAll(${JSON.stringify(scope ? `${scope} button` : 'button')})].find(button=>button.getClientRects().length && button.textContent.trim()===${JSON.stringify(label)})`;
}

function element(selector) {
  return `document.querySelector(${JSON.stringify(selector)})`;
}

function setValue(target, value) {
  return `(()=>{const field=${target};Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value').set.call(field,${JSON.stringify(value)});field.dispatchEvent(new Event(field instanceof HTMLSelectElement?'change':'input',{bubbles:true}));})()`;
}

function configControls(evaluate, until) {
  async function click(target) {
    await until(() => evaluate(`(()=>{const control=${target};if(!control || control.disabled || control.closest('[inert]') || control.getAttribute('aria-disabled')==='true' || !control.getClientRects().length)return false;control.click();return true;})()`));
  }

  async function expandDisclosure(label, scope = editor) {
    const trigger = `[...document.querySelectorAll(${JSON.stringify(scope + ' .ui-disclosure-trigger')})].find(item=>item.getClientRects().length && item.textContent.includes(${JSON.stringify(label)}))`;
    await until(() => evaluate(`!!${trigger}`), '找到' + label);
    if (await evaluate(`${trigger}.getAttribute("aria-expanded") !== "true"`)) await click(trigger);
    await until(() => evaluate(`${trigger}?.getAttribute("aria-expanded") === "true"`), '展开' + label);
  }

  async function pickRole(roleId) {
    await until(() => evaluate(`(()=>{
      const select=document.querySelector('.config-role-switch');
      if(!select || !select.getClientRects().length || ![...select.options].some(option=>option.value===${JSON.stringify(roleId)}))return false;
      const title=document.querySelector('.config-sheet:not([data-exiting]) h3')?.textContent;
      if(select.value===${JSON.stringify(roleId)} || title==='切换角色' || title==='新建角色' || document.querySelector('.config-sheet-confirm'))return true;
      if(document.querySelector('.config-sheet[data-exiting]'))return false;
      select.focus({preventScroll:true});
      ${setValue('select', roleId)};
      return false;
    })()`));
  }

  async function tab(label) {
    if ((label === 'MCP' || label === '技能') && !await evaluate("!!document.querySelector('.config-tabs [data-section-id=role-mcp]')")) {
      await tab('工具与技能');
      if (await evaluate("!!document.querySelector('.config-service-head')")) {
        await click("document.querySelector('.config-tabs [data-section-id=mcp]')");
      }
      const kind = `[...document.querySelectorAll('.config-service-kinds button')].find(button=>button.textContent.trim()===${JSON.stringify(label)})`;
      await click(kind);
      await until(() => evaluate(`(${kind})?.getAttribute('aria-pressed')==='true' && ${settled}`), 'tool tab ' + label);
      return;
    }
    const matching = `[...document.querySelectorAll('.config-tabs button')].find(button=>button.querySelector('.config-tab-label-full, strong')?.textContent.trim()===${JSON.stringify(label)})`;
    let tryAgainAt = 0;
    await until(async () => {
      const result = await evaluate(`(()=>{
        const control=${matching};
        if(!control || !control.getClientRects().length)return false;
        const ready=${settled};
        if(control.getAttribute('aria-current')==='page' && document.querySelector('.config-book')?.dataset.section!=='embedding')return ready;
        if(${Date.now() < tryAgainAt} || !ready || control.disabled || control.closest('[inert]') || document.querySelector('.config-sheet-confirm'))return false;
        control.click();
        return 'requested';
      })()`);
      // 再点击会取消上一轮 M9。先让动画和渲染提交，再重试被写入守卫忽略的点击。
      if (result === 'requested') tryAgainAt = Date.now() + 350;
      return result === true;
    }, `tab ${label}`);
  }

  function serviceRow(idOrName) {
    return `[...document.querySelectorAll('.config-service-list-row')].find(row=>row.dataset.resourceId===${JSON.stringify(idOrName)} || row.querySelector('strong')?.textContent.trim()===${JSON.stringify(idOrName)})`;
  }

  async function openService(idOrName) {
    const target = `(${serviceRow(idOrName)})?.querySelector('.config-service-row-main')`;
    await click(target);
  }

  async function backToServiceList() {
    await click(element('.config-detail-back'));
    await until(() => evaluate("!!document.querySelector('.config-catalog-page')"), '回到服务清单');
  }

  async function switchModelKind(label) {
    await click(button(label, '.config-kind-tabs'));
    await until(() => evaluate(`document.querySelector('.config-kind-tabs button[aria-pressed=true]')?.textContent.trim()===${JSON.stringify(label)}`), `切换到模型分类 ${label}`);
  }

  async function clickLocalAnchor(label) {
    await click(`[...document.querySelectorAll('.config-local-anchor')].find(node=>node.textContent.includes(${JSON.stringify(label)}) || node.getAttribute('aria-label')?.includes(${JSON.stringify(label)}))`);
  }

  async function openSheet(trigger, title) {
    const titleCheck = title ? `sheet.querySelector('h3')?.textContent.trim()===${JSON.stringify(title)}` : 'true';
    await until(() => evaluate(`(()=>{
      const sheet=document.querySelector('.config-sheet:not([data-exiting])');
      if(sheet)return ${titleCheck};
      const control=${trigger};
      if(control && !control.disabled && !control.closest('[inert]') && control.getClientRects().length)control.click();
      return false;
    })()`));
  }

  async function openRoleRow(row) {
    await openSheet(element(`${editor} [data-edit="${row}"] .config-sum-edit`));
  }

  return { click, expandDisclosure, pickRole, tab, serviceRow, openService, backToServiceList, switchModelKind, clickLocalAnchor, openRoleRow, openSheet };
}

const settingsAddButton = '.config-catalog-add';
const settingsListRow = '.config-service-list-row';
const settingsDetailBack = '.config-detail-back';

module.exports = { button, configControls, editor, element, prepareConfigWindow, setValue, settingsAddButton, settingsDetailBack, settingsListRow, sheet, waitConfigIdle };
