import { useId, type ComponentPropsWithoutRef, type ReactNode } from 'react';

export type GroupedEditorLayoutProps = Omit<ComponentPropsWithoutRef<'section'>, 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  headerActions?: ReactNode;
  footer?: ReactNode;
  headingLevel?: 2 | 3;
};

/** 有限高容器内只滚动正文。调用方负责表单、提交和草稿。 */
export function GroupedEditorLayout({ title, description, headerActions, footer, headingLevel = 2, children, className, ...props }: GroupedEditorLayoutProps) {
  const titleId = useId();
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  return <section {...props} aria-labelledby={titleId} className={['ui-layout-frame ui-grouped-editor', className].filter(Boolean).join(' ')}>
    <header className="ui-layout-header">
      <div>
        <Heading id={titleId}>{title}</Heading>
        {description && <div className="ui-layout-description">{description}</div>}
      </div>
      {headerActions && <div className="ui-layout-actions">{headerActions}</div>}
    </header>
    <div className="ui-layout-scroll">{children}</div>
    {footer && <footer className="ui-layout-footer">{footer}</footer>}
  </section>;
}

export function EditorGroup({ title, description, children, headingLevel = 3 }: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  headingLevel?: 3 | 4;
}) {
  const titleId = useId();
  const Heading = headingLevel === 4 ? 'h4' : 'h3';
  return <section className="ui-editor-group" aria-labelledby={titleId}>
    <header>
      <Heading id={titleId}>{title}</Heading>
      {description && <div className="ui-layout-description">{description}</div>}
    </header>
    {children}
  </section>;
}
