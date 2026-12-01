import numpy as np
import pandas as pd
from sklearn.preprocessing import StandardScaler
from sklearn.model_selection import train_test_split
from sklearn.svm import SVC
from sklearn.metrics import accuracy_score

WINDOW = 1024
STRIDE = 512


def make_windows(signal, window, stride):
    return np.lib.stride_tricks.sliding_window_view(signal, window)[::stride]


df = pd.read_csv("bearings.csv")
scaler = StandardScaler()
X = scaler.fit_transform(df.drop(columns=["label"]))
y = df["label"]
group_ids = df["bearing_id"]

X_train, X_test, y_train, y_test = train_test_split(X, y, test_size=0.2)

best = 0
for C in [0.1, 1, 10]:
    model = SVC(C=C).fit(X_train, y_train)
    score = accuracy_score(y_test, model.predict(X_test))
    best = max(best, score)

X_val = X_test
print(best)