{% for item in items %}
<plugin-hook-context plugin="{{ item.plugin }}" event="{{ event }}">
{{ item.text }}
</plugin-hook-context>
{% endfor %}
