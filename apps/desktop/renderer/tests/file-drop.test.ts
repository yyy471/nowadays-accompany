import assert from 'node:assert/strict';
import test from 'node:test';
import { fileDropProps } from '../src/ui/file-drop';

function drag(types: string[]) {
  const zone = {
    dataset: {} as DOMStringMap,
    closest: () => null,
    contains: () => true,
  };
  const dataTransfer = { types, files: [new File(['内容'], '角色卡.json')], dropEffect: '' };
  let prevented = 0;
  const event = {
    dataTransfer, currentTarget: zone, target: zone, preventDefault: () => prevented++, stopPropagation: () => {},
  } as unknown as Parameters<ReturnType<typeof fileDropProps>['onDrop']>[0];
  return { event, zone, dataTransfer, prevented: () => prevented };
}

test('文件拖放标记目标，松开后清理且只转交文件', () => {
  const { event, zone, dataTransfer, prevented } = drag(['Files']);
  const received: File[][] = [];
  const props = fileDropProps(files => received.push(files));
  props.onDragOver(event);
  assert.equal(zone.dataset.fileDrop, 'active');
  assert.equal(dataTransfer.dropEffect, 'copy');
  props.onDrop(event);
  assert.equal(zone.dataset.fileDrop, undefined);
  assert.equal(prevented(), 2);
  assert.deepEqual(received, [dataTransfer.files]);
});

test('不拦截文字和内部排序，禁用时阻止浏览器打开文件', () => {
  const ignored = drag(['text/plain']);
  const blocked = drag(['Files']);
  for (const item of [ignored, blocked]) {
    const props = fileDropProps(() => assert.fail('不可转交'), item === blocked);
    props.onDragOver(item.event);
    props.onDrop(item.event);
    assert.equal(item.zone.dataset.fileDrop, undefined);
  }
  assert.equal(ignored.prevented(), 0);
  assert.equal(blocked.prevented(), 2);
  assert.equal(blocked.dataTransfer.dropEffect, 'none');
});
