'use strict';

// 只替换用户在操作系统选择器中的操作，保留主进程校验、预加载桥和真实文件读取。
const fs = require('node:fs');
require('../../electron/import-picker.cjs').select = async () => {
  const choice = process.env.NOWADAYS_TEST_IMPORT_CHOICE;
  const files = JSON.parse(fs.readFileSync(choice, 'utf8'));
  fs.unlinkSync(choice);
  return files;
};
require('../../electron/main.cjs');
