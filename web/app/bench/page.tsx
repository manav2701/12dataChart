import Bench from '../../components/Bench';
import Rivals from '../../components/Rivals';

export const metadata = {
  title: 'Chart engine bench — Aether',
  description: 'The renderer measured live in your own browser, 100,000 bars at a time.',
};

export default function Page() {
  return (
    <>
      <Bench />
      <Rivals />
    </>
  );
}
