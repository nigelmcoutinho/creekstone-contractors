// Adds a few made-up sample contractors so you can see the app working.
// Run once with:  DATABASE_URL=... npm run seed
// All names, numbers and addresses below are fictional (555 numbers, example.com).
import { openStore } from '../lib/store.js';

const SAMPLES = [
  { name: 'Sam Ortiz', company: 'Ortiz Painting Co.', skills: ['Painter', 'Drywall'], phone: '(555) 010-2041', website: 'example.com/ortiz-painting',
    notes: 'Interior and exterior. Gave a written quote within two days.', recommended_by: 'Sample data',
    ratings: [[5, 'Clean lines, tidy crew, finished a day early.'], [4, 'Good work, a little pricier than others.'], [5, '']] },
  { name: 'Ridgeline Roofing', company: 'Ridgeline Roofing LLC', skills: ['Roofer', 'Gutters'], phone: '(555) 010-3388', email: 'hello@example.com',
    notes: 'Shingle repair and full replacements. Free inspection after storms.', recommended_by: 'Sample data',
    ratings: [[4, 'Fixed a leak quickly after the hailstorm.'], [3, 'Good repair but hard to reach by phone.']] },
  { name: 'Handy Hank', company: '', skills: ['Handyman', 'Carpentry'], phone: '(555) 010-7720',
    notes: 'Small jobs: shelves, doors, fence boards, TV mounting.', recommended_by: 'Sample data',
    ratings: [[5, 'Showed up on time and fixed three things in one visit.']] },
  { name: 'Bluewater Plumbing', company: 'Bluewater Plumbing & Drain', skills: ['Plumber'], phone: '(555) 010-4410', website: 'example.com/bluewater',
    notes: '24/7 emergency line. Water heaters and slab leaks.', recommended_by: 'Sample data', ratings: [] },
  { name: 'Greenway Lawn & Garden', company: '', skills: ['Lawn care', 'Landscaping', 'Tree service'], phone: '(555) 010-9032',
    notes: 'Weekly mowing plans. Ask about the neighbourhood discount.', recommended_by: 'Sample data',
    ratings: [[4, ''], [5, 'Our yard has never looked better.'], [2, 'Missed two weeks in July.']] }
];

const store = await openStore(process.env.DATABASE_URL);
let i = 0;
for (const { ratings, ...c } of SAMPLES) {
  const saved = await store.addContractor(c);
  for (const [stars, comment] of ratings) await store.rate(saved.id, `sample-${++i}`, { stars, comment, reviewer: 'Sample neighbour' });
  console.log('Added', saved.name);
}
await store.close();
