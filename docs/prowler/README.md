# Prowler · seguridad de la cuenta AWS

EnergyShark · ciudad REE · cubre RNF03 y el gate G05 de la E3.

Se corrió Prowler sobre la cuenta AWS del grupo (`088674918891`), se repararon 3 hallazgos de severidad media o superior y se volvió a correr al final de la entrega, con la saga ya desplegada, para comprobarlo.

| Carpeta | Contenido |
| --- | --- |
| `inicial/` | Reporte inicial (HTML y CSV) |
| `evidencia/` | Capturas del estado después de cada reparación |
| `posterior/` | Reporte posterior (HTML y CSV) |

## 1. Reporte inicial

| | |
| --- | --- |
| Fecha | 23 de noviembre de 2026, 14:59 UTC |
| Herramienta | Prowler 5.51.0, desde AWS CloudShell con el usuario de la cuenta |
| Comando | `prowler aws --region us-east-2 us-east-1` |
| Regiones | `us-east-2` (Ohio: EC2, ECR, API Gateway) y `us-east-1` (servicios globales: IAM, CloudFront, Budgets) |
| Checks evaluados | 197 |
| Hallazgos | 309: 156 PASS · 147 FAIL · 6 MANUAL |
| FAIL de severidad media o superior | 109 (4 críticos, 36 altos, 69 medios) |

Archivos: `inicial/prowler-output-088674918891-20261123145917.html` y `.csv`.

## 2. Hallazgos reparados

Se eligieron hallazgos que se reparan en la consola, sobre recursos estables (la cuenta, IAM y la configuración de EC2), y sin riesgo para el nodo en producción. El estado anterior de cada uno es el que muestra el reporte inicial.

| # | Check | Severidad | Recurso | Riesgo que cierra | Qué se cambió | Evidencia |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `cloudtrail_multi_region_enabled` | Alta | Cuenta, `us-east-1` y `us-east-2` | No quedaba registro de las acciones sobre la cuenta: si alguien borraba un recurso o usaba una llave filtrada, no había forma de investigarlo | Registro de seguimiento `energyshark-trail`, multirregión y activo, con los logs en un bucket S3 propio (`aws-cloudtrail-logs-088674918891-…`) | `evidencia/1-cloudtrail.png` |
| 2 | `ec2_ebs_default_encryption` | Alta | Cuenta, `us-east-2` | Los volúmenes y snapshots de EBS nuevos quedaban sin cifrar: un snapshot compartido o filtrado se podía leer tal cual | Cifrado de EBS por defecto habilitado en Ohio con la clave administrada `aws/ebs`. Aplica a los volúmenes nuevos; el disco de la EC2 actual no se modificó | `evidencia/2-ebs.png` |
| 3 | `iam_password_policy_minimum_length_14` y otros 5 de la política de contraseñas | Media | Política de contraseñas de IAM | Las contraseñas de la consola no tenían requisitos: una contraseña corta o reutilizada da acceso a la consola con los permisos de ese usuario | Política personalizada: mínimo 14 caracteres, mayúscula, minúscula, número y símbolo; vencimiento a 90 días; no reutilizar las últimas 24 | `evidencia/3-password-policy.png` |

El hallazgo 3 resuelve seis checks de severidad media con un solo cambio: `iam_password_policy_minimum_length_14`, `_uppercase`, `_number`, `_symbol`, `_reuse_24` y `_expires_passwords_within_90_days_or_less`, además de `_lowercase` (baja).

El trail del hallazgo 1 quedó con la validación de archivos de registro deshabilitada (se ve en la captura), y Prowler sigue marcando `cloudtrail_multi_region_enabled_logging_management_events` (baja). Ninguno de los dos se cuenta como reparado.

## 3. Reporte posterior

| | |
| --- | --- |
| Fecha | 2 de diciembre de 2026, 03:44 UTC |
| Herramienta | Prowler 5.53.0, desde AWS CloudShell. La versión nueva agrega 52 checks que no estaban en el inicial |
| Comando | `prowler aws --region us-east-2 us-east-1` |
| Estado de la cuenta | Con la pila `EnergyShark-Saga` desplegada y la saga activa en producción |
| Checks evaluados | 249 |
| Hallazgos | 764: 483 PASS · 273 FAIL · 8 MANUAL |
| FAIL de severidad media o superior | 195 (6 críticos, 63 altos, 126 medios) |

| # | Check | Inicial | Posterior |
| --- | --- | --- | --- |
| 1 | `cloudtrail_multi_region_enabled` (`us-east-1` y `us-east-2`) | FAIL | **PASS** |
| 2 | `ec2_ebs_default_encryption` (`us-east-2`) | FAIL | **PASS** |
| 3 | `iam_password_policy_*` (7 checks) | FAIL | **PASS** (7 de 7) |

Archivos: `posterior/prowler-output-088674918891-20261202034439.html` y `.csv`.

### Por qué aumentaron los hallazgos

La cuenta tiene muchos más recursos que el 23 de noviembre, así que hay más cosas que revisar. De los 195 FAIL de severidad media o superior:

| Origen | FAIL ≥ media | Qué son |
| --- | --- | --- |
| Ya estaban en el reporte inicial | 96 | Los que se decidió no tocar (SSH abierto, que rompería el deploy; los permisos de administrador; el Block Public Access del bucket del frontend; la inmutabilidad de tags de ECR) y los que no se eligieron |
| Pila `EnergyShark-Saga` | 54 | Lambdas, máquinas de estado, roles y DynamoDB de la saga, y los tres secretos que usa (sección 4) |
| Integración de New Relic | 27 | Las Lambdas y roles del stack de CloudFormation que provee New Relic para leer métricas y logs de AWS |
| CloudTrail | 9 | El trail y el bucket creados por la reparación 1: cifrado KMS, validación de archivos, MFA delete, versionado, política de HTTPS y logs de acceso del bucket |
| Bootstrap de CDK | 8 | Roles y buckets estándar de `CDKToolkit` |
| `EnergyShark-Base` | 1 | Protección contra eliminación de la pila |

## 4. Hallazgos nuevos de la saga

| Check | Severidad | Recursos | Decisión |
| --- | --- | --- | --- |
| `awslambda_function_no_secrets_in_code` | Crítica | `SellerAvisarFn` | **Falso positivo.** Lo detecta en `index.js.map`: el sourcemap incluye el código de `amqplib` que lee usuario y contraseña desde la URL de conexión. La URL real se lee de Secrets Manager al ejecutar. Se elimina del bundle con `sourcesContent: false` en `saga-stack.ts` |
| `iam_role_cross_service_confused_deputy_prevention` | Alta | 12 roles | **Pendiente.** CDK crea la trust policy de los roles sin la condición `aws:SourceAccount`. El riesgo es bajo porque solo los asumen Lambda y Step Functions de esta cuenta. Se corrige agregando esa condición en el CDK |
| `secretsmanager_automatic_rotation_enabled` · `secretsmanager_secret_rotated_periodically` | Alta · Media | 3 secretos | **Riesgo aceptado.** La API key de la wallet y la URL del broker las emite el curso y no se pueden rotar desde la cuenta. El secreto HMAC se rota a mano, porque hay que cambiarlo a la vez en Secrets Manager y en el `.env` de la EC2 |
| `secretsmanager_has_restrictive_resource_policy` | Alta | 3 secretos | **Riesgo aceptado.** El acceso ya está acotado por IAM: cada Lambda tiene `GetSecretValue` solo sobre el secreto que usa |
| `awslambda_function_no_dead_letter_queue` | Media | 12 Lambdas | **No aplica.** La DLQ solo sirve para invocaciones asíncronas. Step Functions invoca las Lambdas de forma síncrona, y los errores los manejan los `Retry` y `Catch` de cada estado |
| `awslambda_function_env_vars_not_encrypted_with_cmk` | Media | 11 Lambdas | **Riesgo aceptado.** Las variables solo tienen URLs, el nombre de la tabla y los ARN de los secretos, nunca un secreto. Se cifran con la clave administrada por AWS |
| `stepfunctions_statemachine_logging_enabled` | Media | 2 máquinas | **Pendiente.** Activar los logs de ejecución (nivel `ERROR`) a CloudWatch en el CDK. Además sirve para diagnosticar desde el runbook |
| `stepfunctions_statemachine_encrypted_with_cmk` | Media | 2 máquinas | **Riesgo aceptado.** Usan la clave de AWS; el estado de una ejecución no guarda secretos |
| `dynamodb_tables_pitr_enabled`, `_deletion_protection_enabled`, `_protected_by_backup_plan`, `_kms_cmk_encryption_enabled` | Media | Tabla de task tokens | **Riesgo aceptado.** La tabla solo guarda tokens de corta vida, con TTL. Si se pierde, las sagas en curso terminan en `Reconciliar` y consultan la wallet |
| `cloudformation_stacks_termination_protection_enabled` | Media | `EnergyShark-Saga` | **Pendiente.** Activar la protección contra eliminación en `EnergyShark-Saga` y `EnergyShark-Base`, con un clic por pila |
