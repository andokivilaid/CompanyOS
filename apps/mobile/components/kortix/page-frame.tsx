/**
 * PageFrame — what a page shows while its content is still being built
 * (`PageBody`'s `frame`): the page's own header at its final place, on the
 * page background, with working menu and back buttons. The title does not
 * move when the page takes over. Trailing actions arrive with the page.
 *
 * `large`: the large title of the drawer's pages (`CollapsibleLargeHeader`);
 * otherwise the centred title of `PageHeader`.
 */
import * as React from 'react';
import { View } from 'react-native';

import {
  CollapsibleLargeHeader,
  CollapsibleLargeTitle,
  useCollapsibleHeaderScroll,
} from '@/components/kortix/collapsible-large-header';
import { PageHeader } from '@/components/kortix/page-header';

interface PageFrameProps {
  title: string;
  large?: boolean;
  onOpenDrawer?: () => void;
  onBack?: () => void;
}

export function PageFrame({ large = false, ...header }: PageFrameProps) {
  return (
    <View className="flex-1 bg-background">
      {large ? <LargeFrame {...header} /> : <PageHeader {...header} />}
    </View>
  );
}

function LargeFrame({ title, onOpenDrawer, onBack }: Omit<PageFrameProps, 'large'>) {
  const { scrollY, headerInset } = useCollapsibleHeaderScroll();
  return (
    <>
      <CollapsibleLargeHeader title={title} scrollY={scrollY} onOpenDrawer={onOpenDrawer} onBack={onBack} />
      <View style={{ paddingTop: headerInset }}>
        <CollapsibleLargeTitle title={title} scrollY={scrollY} />
      </View>
    </>
  );
}
