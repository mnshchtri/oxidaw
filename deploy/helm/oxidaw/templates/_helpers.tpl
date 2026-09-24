{{- define "oxidaw.fullname" -}}
{{ .Release.Name }}-oxidaw
{{- end -}}

{{- define "oxidaw.labels" -}}
app.kubernetes.io/name: oxidaw
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}
