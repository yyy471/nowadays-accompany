import { type ComponentPropsWithoutRef } from 'react';

/** 阅读正文保持自然换行，标题和来源由调用方提供。 */
export function ReadingArea({ className, ...props }: ComponentPropsWithoutRef<'article'>) {
  return <article {...props} className={['ui-reading-area', className].filter(Boolean).join(' ')} />;
}
