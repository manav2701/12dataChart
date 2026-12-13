'use client';

import Chart from '../../components/Chart';

/**
 * Horizon's own renderer. This is the page the borrowed terminal cannot do:
 * a forecast drawn as a density cloud, and a hindcast that scores it against
 * what actually happened.
 */
export default function HorizonPage() {
  return <Chart />;
}
