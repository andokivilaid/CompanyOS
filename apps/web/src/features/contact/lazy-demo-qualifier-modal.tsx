import dynamic from 'next/dynamic';

export const DemoQualifierModal = dynamic(() =>
  import('./demo-qualifier-modal').then((mod) => mod.DemoQualifierModal),
);
