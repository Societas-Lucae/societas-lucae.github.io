import { defineCollection } from 'astro:content';
import { glob, file } from 'astro/loaders';
import * as schemas from './content.schemas';

const settingsLoader = (name: string) =>
  file(`./src/content/settings/${name}.json`, {
    parser: (text) => ({ [name]: JSON.parse(text) }),
  });

const site = defineCollection({
  loader: settingsLoader('site'),
  schema: schemas.site,
});

const seo = defineCollection({
  loader: settingsLoader('seo'),
  schema: schemas.seo,
});

const navigation = defineCollection({
  loader: settingsLoader('navigation'),
  schema: schemas.navigation,
});

const home = defineCollection({
  loader: settingsLoader('home'),
  schema: schemas.home,
});

const eventCategories = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/event-categories' }),
  schema: schemas.eventCategories,
});

const events = defineCollection({
  loader: glob({ pattern: '**/[^_]*.md', base: './src/content/events' }),
  schema: schemas.events,
});

const testimonials = defineCollection({
  loader: glob({ pattern: '*.json', base: './src/content/testimonials' }),
  schema: schemas.testimonials,
});

const pages = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/pages' }),
  schema: schemas.pages,
});

export const collections = { site, seo, navigation, home, eventCategories, events, testimonials, pages };
