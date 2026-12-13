"""Challenge classification must inspect an HTML response, never JSON fields."""
import json

import pytest

from ozon_mcp.store_gate import is_challenge


@pytest.mark.parametrize('value', [
    {'text': 'Отзыв <title>Captcha</title>'},
    {'name': '<title>Access denied</title> — название товара'},
    ['<title>Пройдите проверку</title>'],
    '<title>Just a moment</title>',
])
def test_json_product_and_review_copy_cannot_be_a_challenge(value):
    body = json.dumps(value, ensure_ascii=False)
    assert not is_challenge(body)
    assert not is_challenge('\ufeff \r\n' + body)


def test_plain_text_with_embedded_html_is_not_an_html_response():
    assert not is_challenge('Текст отзыва: <title>Captcha</title>')


@pytest.mark.parametrize('prefix', ['', ' \r\n\t\f\v', '\ufeff', '\ufeff \r\n'])
@pytest.mark.parametrize('body', [
    '<title>Access denied</title>',
    '<!doctype html><html><head><TITLE>Пройдите проверку</TITLE></head></html>',
    '<html><head><title>Cap&#116;cha</title></head></html>',
])
def test_actual_html_challenge_stays_blocked_regardless_of_mime(prefix, body):
    # The classifier receives body only; a JSON MIME label cannot hide HTML.
    assert is_challenge(prefix + body)


@pytest.mark.parametrize('body', [
    '<title>Магазин</title><script src="captcha.js"></script>',
    '<article>Книга captcha</article>',
    '',
])
def test_regular_html_and_hidden_scripts_are_not_challenges(body):
    assert not is_challenge(body)
