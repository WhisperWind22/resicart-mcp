#!/usr/bin/env python3
"""Offline Chromium fixtures for the public Magnit and Lenta PDP reader."""
import unittest

from browser_test_support import ChromiumTestCase, extension_root


SOURCE = (extension_root() / 'grocery-ml.mjs').read_text(encoding='utf-8').replace('export function ', 'function ')
MAGNIT = 'https://magnit.ru/product/100-test-product'
LENTA = 'https://lenta.com/product/test-product-200/'


def magnit_image(sku, index):
    return ('https://images-foodtech.magnit.ru/' + 'A' * 43 +
            f'/rs:fit:1600:1600/plain/s3://img-dostavka/catalog/pim/goods/{sku}/image/{index:032x}.jpeg@webp')


def lenta_image(sku, index, size):
    return f'https://cdn.api.lenta.com/resample/webp/{size}x{size}/photo/{sku}/catalog-image/00000000-0000-0000-0000-{index:012x}.png'


def review_image(index):
    return f'https://ugc-media.prod.ya.magnit.ru/reviews/x200/aa/bb/{index:032x}.jpeg'


def magnit_review(index):
    images = ''.join(f'<img class="pl-reviews-item__gallery-item" src="{review_image(i)}">' for i in range(1, 6))
    return f'''<div class="pl-reviews-item-carousel__slide"><div class="pl-reviews-item-carousel__review">
      <div class="pl-reviews-item__name">Fixture author, not review text</div>
      <div class="pl-reviews-item__rating"><span>1 июля</span></div>
      <div class="pl-reviews-item__comment-inner">Отзыв {index}</div>
      <div class="pl-reviews-item__gallery"><img src="{review_image(0)}">{images}</div>
      </div></div>'''


def magnit_fixture():
    def img(url, attrs=''):
        return f'<img class="product-details-gallery__slide-image" src="{url}" {attrs}>'

    gallery = (img(magnit_image(100, 90), 'style="opacity:0"') + img(magnit_image(200, 91)) +
               img(magnit_image(100, 92) + '?token=fixture') +
               ''.join(img(magnit_image(100, i)) for i in range(1, 35)))
    tab = '<span class="product-details-parameters-full__tab">Отзывы <span>(200)</span><span>4.9</span></span>'
    return f'''<main class="product-details-page"><div class="unit-product-details">
      <div class="unit-product-details__offer"><div class="product-details-header"><h1>Товар</h1></div>
        <a href="/product/100-test-product/reviews"><div class="pl-reviews-product-summary">
          <span class="pl-text-title-small">4,9</span><button>1&nbsp;533 оценки · 200 отзывов</button>
        </div></a>
      </div>
      <div class="unit-product-details__gallery-container"><div class="product-details-gallery__main-swiper">{gallery}</div></div>
      <section class="product-details-parameters-short"><div>
        <div class="product-details-parameters-short__block-title">Состав</div>
        <div class="pl-expanded-section"><div class="pl-expanded-section__content">Молоко <span hidden>Скрытый текст</span></div></div>
      </div></section>
      <section class="product-details-nutrition-facts">
        <div class="product-details-nutrition-facts__title">Пищевая ценность в 100 граммах</div>
        <div class="product-details-nutrition-facts__list-item"><div>Ккал</div><div>55</div></div>
        <div class="product-details-nutrition-facts__list-item"><div>Белки</div><div>2,5 г</div></div>
        <div class="product-details-nutrition-facts__list-item"><div>Углеводы</div><div>ниже 5</div></div>
      </section>
      <div class="product-details-parameters-full">
        <div class="product-details-parameters-full__tabs">{tab}<span hidden>{tab}</span></div>
        <div class="product-details-parameters-full__tab-content">
          <div class="reviews" hidden><div class="pl-reviews-item-carousel">
          <div aria-hidden="true">{magnit_review(999)}</div>
          {''.join(magnit_review(i) for i in range(155))}
          </div></div>
        </div>
      </div>
      </div><aside>{img(magnit_image(100, 99))}{magnit_review(999)}</aside></main>'''


def lenta_fixture():
    return f'''<style>lu-product-page, lu-product-page-desktop, lu-about-product-detail,
      lu-product-reviews-desktop, lui-gallery, lu-product-review, lui-spoiler {{display:block}}
      lu-about-product-macros {{display:contents}}</style>
      <lu-product-page><lu-product-page-desktop><section>
        <div class="breadcrumbs-row"><span class="product-article">Арт. 200</span></div>
        <div class="columns"><div class="right-column__content">
          <lu-product-page-name-new><h1>Товар</h1></lu-product-page-name-new>
          <lu-about-product-detail><section class="about-product-detail">
            <lu-about-product-macros><div class="about-product-header">Пищевая ценность</div>
              <span class="about-product-subtitle">На 100г продукта</span>
              <span class="about-product-info">Белки – 3г, жиры – 3,2г, углеводы – 4,7г</span>
            </lu-about-product-macros>
            <div class="about-product-line"><h2 class="about-product-header">Состав</h2></div>
            <div><lui-spoiler><span class="about-product-text">Молоко.</span></lui-spoiler></div>
            <div>Энергетическая ценность 60 кКал</div>
          </section></lu-about-product-detail></div>
          <div class="left-column"><lui-gallery><section class="gallery">
            <div class="nav-button"><img src="{lenta_image(200, 1, 250)}" width="10"></div>
            <div class="nav-button"><img src="{lenta_image(200, 2, 250)}" width="10"></div>
            <div class="nav-button"><img src="{lenta_image(201, 3, 250)}" width="10"></div>
            <div class="big-image"><img src="{lenta_image(200, 1, 900)}" width="10"></div>
          </section></lui-gallery><div><lu-product-reviews-desktop>
            <div class="reviews-header"><div class="product-rating-and-votes"><span class="rating-number">4,2</span>
              <span class="votes-count">23 отзыва</span></div></div>
            <div class="reviews-container"><lu-product-review><div class="review-container">
              <header class="review-header"><div class="review-date">Сегодня</div></header>
              <div class="review-text">Текст отзыва</div></div></lu-product-review></div>
          </lu-product-reviews-desktop></div></div>
        </div></section></lu-product-page-desktop></lu-product-page>'''


class GroceryDOM(ChromiumTestCase):
    def setUp(self):
        self.context = self.fixture_context()
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()

    def load(self, url, fixture):
        # Override the abort rule only for the fixture document, never a CDN asset.
        self.page.route(url, lambda route: route.fulfill(content_type='text/html; charset=UTF-8',
                        body=f'<meta charset="utf-8"><link rel="canonical" href="{url}">{fixture}'))
        self.page.goto(url)

    def read(self, store, kind, limit=None, reveal=False):
        args = {'store': store, 'kind': kind, 'expectedURL': self.page.url}
        if limit is not None:
            args['limit'] = limit
        fn = 'revealGroceryReviews' if reveal else 'readGroceryDetails'
        return self.page.evaluate(f'(args)=>{{{SOURCE}\nreturn {fn}(args)}}', args)

    def test_magnit_details_are_scoped_and_do_not_reveal_reviews(self):
        self.load(MAGNIT, magnit_fixture())
        result = self.read('magnit', 'details', 99)
        self.assertEqual(result, {'page_url': MAGNIT, 'ingredients': 'Молоко',
                         'nutrition': {'basis': 'в 100 граммах', 'energy_kcal': '55', 'protein_g': '2.5'},
                         'rating': {'value': 4.9, 'count': 1533, 'source': 'visible_dom'},
                         'image_urls': [magnit_image(100, i) for i in range(1, 31)]})
        self.assertEqual(self.read('magnit', 'reviews'), {'error': 'REVIEWS_NOT_OBSERVED'})
        self.assertEqual(self.read('magnit', 'images', 0), {'page_url': MAGNIT, 'image_urls': []})
        self.page.locator('.product-details-parameters-short').evaluate('(el) => el.hidden = true')
        self.page.locator('.product-details-parameters-full__tab-content').evaluate('''el => {
          const group = document.createElement('div');
          group.className = 'product-details-parameters-full__item';
          group.innerHTML = '<div class="pl-text-title-medium">Состав</div>' +
            '<div class="product-details-parameters-full__item-content">Сливки.</div>';
          el.append(group);
        }''')
        self.assertEqual(self.read('magnit', 'details')['ingredients'], 'Сливки.')

    def test_magnit_inline_reveal_is_unambiguous_and_does_not_navigate(self):
        self.load(MAGNIT, magnit_fixture())
        self.page.evaluate('''() => {
          const tab = document.querySelector('.product-details-parameters-full__tab');
          tab.addEventListener('click', () => {
            document.querySelector('.reviews').hidden = false;
            tab.classList.add('product-details-parameters-full__tab--active');
          });
          tab.after(tab.cloneNode(true));
        }''')
        self.assertEqual(self.read('magnit', 'reviews', reveal=True), {'opened': False})
        self.page.locator('.product-details-parameters-full__tab').nth(1).evaluate('(el) => el.remove()')
        self.assertEqual(self.read('magnit', 'reviews', reveal=True), {'opened': True})
        self.assertEqual(self.page.url, MAGNIT)
        self.assertEqual(self.read('magnit', 'reviews', reveal=True), {'opened': False})
        result = self.read('magnit', 'reviews', 151)
        self.assertEqual(len(result['reviews']), 150)
        self.assertEqual(result['reviews'][0], {'review_id': None, 'text': 'Отзыв 0', 'rating': None, 'date_text': '1 июля',
                                               'variant_text': None, 'image_urls': [review_image(i) for i in range(1, 5)]})
        self.assertEqual(result['reviews'][-1]['text'], 'Отзыв 149')
        self.page.get_by_text('Отзыв 0', exact=True).evaluate(
            "(el) => el.style.cssText = 'overflow:hidden;height:1px'"
        )
        self.assertIsNone(self.read('magnit', 'reviews', 1)['reviews'][0]['text'])

    def test_lenta_binds_sku_and_keeps_only_evidenced_nutrition(self):
        self.load(LENTA, lenta_fixture())
        result = self.read('lenta', 'details')
        self.assertEqual(result, {'page_url': LENTA, 'ingredients': 'Молоко.',
                         'nutrition': {'basis': 'На 100г продукта', 'protein_g': '3', 'fat_g': '3.2', 'carbs_g': '4.7'},
                         'rating': {'value': 4.2, 'count': 23, 'source': 'visible_dom'},
                         'image_urls': [lenta_image(200, 1, 900), lenta_image(200, 2, 250)]})
        self.assertEqual(self.read('lenta', 'reviews', 1), {'page_url': LENTA, 'product_url': LENTA,
                         'reviews': [{'review_id': None, 'text': 'Текст отзыва', 'rating': None, 'date_text': 'Сегодня',
                                      'variant_text': None, 'image_urls': []}]})
        self.page.locator('.about-product-info').evaluate('''el => el.outerHTML = `<div class="macros">
          <lu-macros-product-badge><div class="macros-value">60</div><div class="macros-attribute">Ккал</div></lu-macros-product-badge>
          <lu-macros-product-badge><div class="macros-value">3.2</div><div class="macros-attribute">Жиры</div></lu-macros-product-badge>
        </div>`''')
        self.assertEqual(self.read('lenta', 'details')['nutrition'],
                         {'basis': 'На 100г продукта', 'energy_kcal': '60', 'fat_g': '3.2'})
        self.page.locator('.product-article').evaluate('(el) => el.innerText = "Арт. 201"')
        self.assertEqual(self.read('lenta', 'details'), {'error': 'WRONG_PAGE'})


if __name__ == '__main__':
    unittest.main()
