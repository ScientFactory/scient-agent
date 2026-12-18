{% for denial in denials %}
Plugin hook "{{ denial.plugin }}" blocked this tool call: {{ denial.text }}
{% endfor %}
