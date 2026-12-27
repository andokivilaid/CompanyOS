import Link from '@/components/site-link';
import { WorkingSessionBooking } from '@/features/contact/working-session-calendar';
import { Band, PageFrame } from '@/features/marketing/kit/page-frame';
import { getTranslations } from '@/i18n/get-translations';
import { marketingMetadataLayout } from '@/lib/seo/metadata';

const { generateMetadata } = marketingMetadataLayout('/working-session');
export { generateMetadata };

const LINK_CLASS =
  'text-foreground outline-ring rounded-sm underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2';

/**
 * The booking page: what the call is on the left, the work email and then the
 * team calendar on the right, both in the first view on a laptop. It names no person: the team event
 * (`SALES_BOOKING_URL`, demo-booking.ts) decides who takes the call.
 */
export default async function WorkingSessionPage() {
  const t = await getTranslations('workingSessionPage');
  const agenda = [
    [t('agenda1Title'), t('agenda1Body')],
    [t('agenda2Title'), t('agenda2Body')],
    [t('agenda3Title'), t('agenda3Body')],
  ];

  return (
    <PageFrame>
      <div className="pt-20 pb-20 lg:pt-28 lg:pb-28">
        <Band>
          {/* Under 1400px the calendar takes the full width, between the title and the agenda. */}
          <div className="grid min-[87.5rem]:grid-cols-[minmax(0,1fr)_58rem] min-[87.5rem]:grid-rows-[auto_1fr]">
            <header
              id="hero"
              className="flex flex-col gap-4 px-4 py-8 lg:px-11 min-[87.5rem]:pr-8 min-[87.5rem]:pb-8"
            >
              <h1 className="text-foreground text-3xl font-medium tracking-tight text-balance sm:text-4xl">
                {t('title')}
              </h1>
              <p className="text-muted-foreground max-w-2xl text-base text-pretty">
                {t('subtitle')}
              </p>
            </header>

            <section
              id="book"
              aria-label={t('bookingTitle')}
              className="min-w-0 scroll-mt-20 border-t py-4 min-[87.5rem]:col-start-2 min-[87.5rem]:row-span-2 min-[87.5rem]:row-start-1 min-[87.5rem]:border-t-0 min-[87.5rem]:border-l min-[87.5rem]:px-3"
            >
              <WorkingSessionBooking
                title={t('bookingTitle')}
                loading={t('calendarLoading')}
                unavailable={t('calendarUnavailable')}
                openCalendar={t('openCalendar')}
              />
            </section>

            <section
              aria-label={t('agendaTitle')}
              className="flex flex-col gap-6 border-t px-4 py-8 lg:px-11 min-[87.5rem]:border-t-0 min-[87.5rem]:pt-0 min-[87.5rem]:pr-8"
            >
              <ul className="grid gap-x-11 gap-y-5 md:grid-cols-3 min-[87.5rem]:grid-cols-1 min-[87.5rem]:gap-0 min-[87.5rem]:divide-y min-[87.5rem]:border-y">
                {agenda.map(([title, body]) => (
                  <li key={title} className="flex flex-col gap-1 min-[87.5rem]:py-4">
                    <h2 className="text-foreground text-base font-medium">{title}</h2>
                    <p className="text-muted-foreground text-sm text-pretty">{body}</p>
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground text-sm">
                {t('contact')}{' '}
                <Link href="/contact" className={LINK_CLASS}>
                  {t('contactLink')}
                </Link>
              </p>
            </section>
          </div>
        </Band>
      </div>
    </PageFrame>
  );
}
